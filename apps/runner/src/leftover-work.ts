// 持ち主が不明な変更には触れず、別の作業フォルダを準備するか起動を断る。
import { type LeaseWithContext, requireBranchPolicy } from "@quartetto/core/pure/worker";
import { projectLocalsOf } from "@quartetto/core/pure/workspace-path";
import { runOnLeaseHost, workDirShell } from "./adapters/workspace.js";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import type { PrepareResult, StepEnv } from "./lifecycle.js";
import { prepareCleanFolder } from "./served-folder.js";

/** パッチの置き場 ($HOME 基準)。作業フォルダの外に置き、戻した後も残す */
export const SALVAGE_DIR = "$HOME/.local/share/quartetto/salvage";
/** 前の lease を探す件数。1台のエージェントでは同じプロジェクトは1つしか動かないので、直前の1件が分かれば足りる */
const RECENT_LEASES = "10";
// close は未コミットの変更があれば断るので閉じた lease は汚したまま終わらず、reassigned は同じ Worker が次の lease で続ける
const CLEAN_RELEASE = /^(closed|stopped|reassigned)\b/;

interface LeaseRow {
  id: string;
  task_id?: string | null;
  status?: string;
  release_reason?: string | null;
  external_ref?: Record<string, unknown> | null;
}

export type LeftoverOwner =
  | { kind: "same_task"; lease: LeaseRow }
  | { kind: "other"; lease: LeaseRow | null; why: string };

/** 作業フォルダの未コミットの変更、未 push のコミット、今のブランチを読む。書き込みはしない */
export function leftoverInspectScript(workdir: string): string {
  return [
    `wd="${workdir}"`,
    'if [ ! -e "$wd/.git" ]; then echo QT_NO_REPO; exit 0; fi',
    'echo "QT_HOME=$HOME"',
    'changes=$(git --no-optional-locks -C "$wd" status --porcelain --untracked-files=normal) || exit 1',
    'if [ -z "$changes" ]; then echo QT_CHANGES=0; else echo "QT_CHANGES=$(printf \'%s\\n\' "$changes" | wc -l | tr -d " ")"; fi',
    // 終了時の unpushedWorkRefusal と同じ範囲を調べる。ローカル専用のリポジトリは対象外。
    'remotes=$(git -C "$wd" remote) || exit 1',
    'if [ -n "$remotes" ] && git -C "$wd" rev-parse --verify -q HEAD >/dev/null; then',
    '  count=$(git -C "$wd" rev-list --count HEAD --not --remotes) || exit 1',
    '  echo "QT_UNPUSHED=$count"',
    "fi",
    'echo "QT_BRANCH=$(git -C "$wd" rev-parse --abbrev-ref HEAD)"',
  ].join("\n");
}

/** 追跡していないファイルも含めてパッチに写し、写せたと確かめてから作業フォルダを HEAD に戻す (失敗したら戻す前に止まる) */
export function leftoverSalvageScript(workdir: string, name: string): string {
  return [
    "set -e",
    `cd "${workdir}"`,
    `mkdir -p "${SALVAGE_DIR}"`,
    `patch="${SALVAGE_DIR}/${name}-$(date +%Y%m%d%H%M%S).patch"`,
    // 追跡していないファイルを diff に載せる intent-to-add は、本物の index を変えないよう写しの index で行う
    'idx="$patch.index"',
    'cp "$(git rev-parse --git-path index)" "$idx"',
    'GIT_INDEX_FILE="$idx" git add --all --intent-to-add',
    'GIT_INDEX_FILE="$idx" git diff --binary HEAD > "$patch"',
    'rm -f "$idx"',
    'test -s "$patch"',
    'git apply --check -R "$patch"',
    "git reset -q --hard HEAD",
    "git clean -fdq",
    "git submodule update --init --recursive >/dev/null 2>&1 || true",
    'echo "QT_SALVAGED=$patch"',
    'echo "QT_LEFT=$(git status --porcelain | wc -l | tr -d " ")"',
  ].join("\n");
}

/** 作業フォルダを最後に使った lease (今の lease を除く直近の1件) から、残った変更が誰のものかを決める */
export function leftoverOwner(
  leasesOut: unknown,
  lease: LeaseWithContext,
  workdir: string,
): LeftoverOwner {
  const items = ((leasesOut as { items?: LeaseRow[] } | null)?.items ?? []).filter(
    (l) => l.id !== lease.lease.id,
  );
  const prev = items[0] ?? null;
  if (!prev)
    return { kind: "other", lease: null, why: "作業フォルダを使った lease が見つからない" };
  if (prev.external_ref?.workdir !== workdir) {
    return {
      kind: "other",
      lease: prev,
      why: `直前の lease ${prev.id} は別の作業フォルダを使った`,
    };
  }
  if (prev.status !== "released") {
    return { kind: "other", lease: prev, why: `直前の lease ${prev.id} がまだ動いている` };
  }
  if (CLEAN_RELEASE.test(prev.release_reason ?? "")) {
    return {
      kind: "other",
      lease: prev,
      why: `直前の lease ${prev.id} は片付けて閉じたので、その後の変更は人間のものかもしれない`,
    };
  }
  if (!lease.lease.task_id || prev.task_id !== lease.lease.task_id) {
    return { kind: "other", lease: prev, why: `直前の lease ${prev.id} は別のタスクのもの` };
  }
  return { kind: "same_task", lease: prev };
}

export async function prepareLeftoverWork(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<string | null | PrepareResult> {
  const shellDir = workDirShell(lease);
  const out = await runOnLeaseHost(caps, lease, leftoverInspectScript(shellDir));
  if (out.includes("QT_NO_REPO")) return null;
  const changes = Number(out.match(/QT_CHANGES=(\d+)/)?.[1] ?? 0);
  const unpushed = Number(out.match(/QT_UNPUSHED=(\d+)/)?.[1] ?? 0);
  if (changes === 0 && unpushed === 0) return null;
  const home = out.match(/QT_HOME=(.*)/)?.[1]?.trim() ?? "";
  const branch = out.match(/QT_BRANCH=(.*)/)?.[1]?.trim() ?? "";
  const workdir = shellDir.replace(/^\$HOME/, home);
  const base = requireBranchPolicy(lease.project.config, lease.project.id).base;

  const leases = env.hubUrl
    ? await hubGet(caps.fetch, env.hubUrl, "/v1/leases", {
        // 作業フォルダは台×プロジェクトで決まるので、エージェントをまたいで前の lease を引く
        host_id: typeof lease.lease.host_id === "string" ? lease.lease.host_id : undefined,
        project_id: lease.project.id,
        limit: RECENT_LEASES,
      }).catch(() => null)
    : null;
  const owner = leases
    ? leftoverOwner(leases, lease, workdir)
    : ({ kind: "other", lease: null, why: "Hub の lease を読めない" } as const);

  // 同じタスクの作業ブランチだけ、その場で再開する。
  if (owner.kind === "same_task") {
    const prevBranch = owner.lease.external_ref?.brief_branch ?? owner.lease.external_ref?.branch;
    if (branch !== base && branch === prevBranch) return null;
  }

  // 未 push のコミットは変更パッチでは退避できないので、元のブランチをそのまま残す。
  if (owner.kind === "other" || unpushed > 0) {
    // CLI によってはブランチを切り替えず、このまま人の作業を読む。全種類で起動前に分離する。
    if (lease.project.repo && !projectLocalsOf(lease.project.config).length) {
      const clean = await prepareCleanFolder(caps, lease, base);
      if (clean) return clean;
    }
    const why =
      owner.kind === "other"
        ? `同じタスクの前の Worker のものと決められない (${owner.why})`
        : "同じタスクの作業ブランチで再開できない";
    return `${workdir} に未コミットの変更 ${changes} 件、未 push のコミット ${unpushed} 件があり、${why}ため起動しませんでした。変更を確認してから始め直してください`;
  }

  const name = owner.lease.id.replace(/[^A-Za-z0-9_-]/g, "");
  let salvaged: string;
  try {
    salvaged = await runOnLeaseHost(caps, lease, leftoverSalvageScript(shellDir, name));
  } catch (err) {
    return `前の lease ${owner.lease.id} が ${workdir} に残した未コミットの変更 ${changes} 件をパッチに写せなかったため、作業フォルダを戻さずに起動を断りました: ${err instanceof Error ? err.message : String(err)}`;
  }
  const patch = (salvaged.match(/QT_SALVAGED=(.*)/)?.[1]?.trim() ?? "").replace(/^\$HOME/, home);
  if (!patch) {
    throw new Error(`パッチの場所を読めませんでした: ${salvaged.trim().slice(-300)}`);
  }
  return {
    external_ref: { salvaged_patch: patch, salvaged_from_lease: owner.lease.id },
    note: `前の lease ${owner.lease.id} が残した未コミットの変更 ${changes} 件を ${patch} に写し、${workdir} を戻しました`,
    brief: [
      "# 前の Worker が残した変更",
      `同じタスクの前の Worker (lease ${owner.lease.id}) が報告を出さずに終わり、作業フォルダに未コミットの変更 ${changes} 件を残していた。`,
      `変更は ${patch} に写し (追跡していないファイルを含む)、作業フォルダは戻してある。`,
      `続きに使えるなら \`git apply ${patch}\` で当て、要らなければ当てない。どちらにしたかを報告に書く。`,
    ].join("\n"),
  };
}
