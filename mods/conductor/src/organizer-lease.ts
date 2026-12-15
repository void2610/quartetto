// 整理役の lease の準備と後片付け。人間の clone を切り替えないため、別の clone とトークンのファイルを台に置く (docs/design/memory-review.md)
import {
  type LeaseWithContext,
  adapterKindOf,
  requireBranchPolicy,
} from "@quartetto/core/pure/worker";
import { organizerTokenMode, organizerUnavailable } from "@quartetto/core/pure/worker-profile";
import { museOrganizerRedeemBrief } from "./adapters/muse.js";
import { projectWorkDirShell, runOnLeaseHost } from "./adapters/workspace.js";
import type { Caps } from "./caps.js";
import { shellQuote } from "./host-shell.js";
import { hubPost } from "./hub-client.js";
import type { PrepareResult, StepEnv } from "./lifecycle.js";
import { SERVED_WORKDIRS_DIR, preparedWorkdirOf } from "./served-folder.js";

function organizerTaskName(taskId: string | null | undefined): string | null {
  return taskId && /^[A-Za-z0-9_-]+$/.test(taskId) ? taskId : null;
}

// Codex の sandbox に状態フォルダ全体を渡さず、このフォルダだけを --add-dir で足すため
export function organizerTokenDir(taskId: string | null | undefined): string {
  return `$HOME/.local/share/quartetto/organizer-tokens/${organizerTaskName(taskId) ?? "default"}`;
}

/** 台の状態フォルダに置くトークンのファイル。指示書にはこの場所と読み方だけを書き、値は書かない */
export function organizerTokenFile(
  taskId: string | null | undefined,
  kind?: string | null,
): string {
  if (organizerTokenMode(kind) === "directory") return `${organizerTokenDir(taskId)}/token`;
  const name = organizerTaskName(taskId);
  return `$HOME/.local/share/quartetto/organizer-token${name ? `-${name}` : ""}`;
}
export function organizerTokenFileBrief(
  taskId: string | null | undefined,
  kind?: string | null,
): string {
  return organizerTokenFile(taskId, kind).replace("$HOME", "~");
}

// 消してよい clone は、別の clone の置き場の直下だけにする
const WORKDIR_RE = /\/\.local\/share\/quartetto\/workdirs\/[A-Za-z0-9._-]+$/;

/** 整理役の task か。task の data の印で判定する */
export function isOrganizerTask(
  task: { data?: Record<string, unknown> | null } | null | undefined,
): boolean {
  return task?.data?.organizer === true;
}

/** 整理役の lease か。task の印か、lease の控えの印で判定する */
export function isOrganizerLease(lease: LeaseWithContext): boolean {
  const task = lease.task as { data?: Record<string, unknown> | null } | undefined;
  return isOrganizerTask(task) || lease.lease.external_ref?.organizer === true;
}

/** 整理役用の clone を用意する。人間の clone は読むだけで、ブランチも作業フォルダも変えない */
export function organizerCloneScript(
  src: string,
  dst: string,
  base: string,
  repoUrl: string,
): string {
  return [
    "set -e",
    `src="${src}"`,
    `dst="${dst}"`,
    `base="${base}"`,
    'mkdir -p "$(dirname "$dst")"',
    'rm -rf "$dst"',
    'url=""',
    'if [ -d "$src/.git" ]; then url=$(git -C "$src" remote get-url origin 2>/dev/null || true); fi',
    'if [ -n "$url" ]; then',
    // 手元の clone から写す (オブジェクトはハードリンクで速い)。remote は本物の origin に向け直す
    '  git clone -q "$src" "$dst"',
    '  git -C "$dst" remote set-url origin "$url"',
    "else",
    `  git clone -q ${shellQuote(repoUrl)} "$dst"`,
    "fi",
    'git -C "$dst" fetch -q --prune origin || true',
    'git -C "$dst" reflog expire --expire=now --all || true',
    'if git -C "$dst" rev-parse --verify -q "refs/remotes/origin/$base" >/dev/null; then',
    '  git -C "$dst" switch -q -C "$base" "origin/$base"',
    "else",
    '  git -C "$dst" switch -q "$base"',
    "fi",
    'git -C "$dst" submodule --quiet update --init --recursive || true',
    'echo "QT_WORKDIR=$(cd "$dst" && pwd -P)"',
  ].join("\n");
}

/** トークンを標準入力から受けて権限 600 のファイルに置く。値は引数にも出力にも出さない */
export function organizerTokenPlaceScript(
  taskId: string | null | undefined,
  kind?: string | null,
): string {
  const file = organizerTokenFile(taskId, kind);
  const dedicated = organizerTokenMode(kind) === "directory";
  const dir = dedicated ? organizerTokenDir(taskId) : "$HOME/.local/share/quartetto";
  return [
    "set -e",
    "umask 077",
    `mkdir -p "${dir}"`,
    ...(dedicated ? [`chmod 700 "${dir}"`] : []),
    `cat > "${file}"`,
    `chmod 600 "${file}"`,
    `mode=$(stat -c %a "${file}" 2>/dev/null || stat -f %Lp "${file}")`,
    'if [ "$mode" != 600 ]; then echo "トークンのファイルの権限が 600 ではありません: $mode" >&2; exit 5; fi',
    ...(dedicated
      ? [
          `dirmode=$(stat -c %a "${dir}" 2>/dev/null || stat -f %Lp "${dir}")`,
          'if [ "$dirmode" != 700 ]; then echo "トークンのフォルダの権限が 700 ではありません: $dirmode" >&2; exit 5; fi',
        ]
      : []),
    "echo QT_TOKEN_PLACED",
  ].join("\n");
}

async function removeOrganizerHostFiles(
  caps: Caps,
  lease: LeaseWithContext,
  workdir: string | null,
): Promise<void> {
  const kind = adapterKindOf(lease);
  const lines = [
    organizerTokenMode(kind) === "directory"
      ? `rm -rf "${organizerTokenDir(lease.lease.task_id)}"`
      : `rm -f "${organizerTokenFile(lease.lease.task_id, kind)}"`,
  ];
  if (workdir) {
    if (!WORKDIR_RE.test(workdir)) {
      throw new Error(`作業フォルダの置き場の外なので消しません: ${workdir}`);
    }
    lines.push(`rm -rf ${shellQuote(workdir)}`);
  }
  lines.push("echo QT_ORGANIZER_CLEANED");
  await runOnLeaseHost(caps, lease, lines.join("\n"), { timeoutMs: 120_000 });
}

async function revokeOrganizerToken(caps: Caps, hubUrl: string, tokenId: string): Promise<void> {
  await hubPost(caps.fetch, hubUrl, `/v1/organizer/tokens/${tokenId}/revoke`, {});
}

/** Muse 向けの準備: 引換コードを発行し、受け取り方と一緒に指示書の末尾へ載せる。トークンの値は載せない */
async function prepareMuseOrganizerLease(
  caps: Caps,
  lease: LeaseWithContext,
  hubUrl: string,
): Promise<PrepareResult> {
  const issued = (await hubPost(caps.fetch, hubUrl, "/v1/organizer/tokens", {
    lease_id: lease.lease.id,
    delivery: "redeem",
  })) as { id?: unknown; redeem_code?: unknown; token?: unknown };
  if (
    typeof issued.id !== "string" ||
    typeof issued.redeem_code !== "string" ||
    !issued.redeem_code ||
    issued.token !== undefined
  ) {
    if (typeof issued.id === "string") {
      await revokeOrganizerToken(caps, hubUrl, issued.id).catch(() => undefined);
    }
    throw new Error("整理役の引換コードの発行の応答が読めませんでした");
  }
  return {
    external_ref: {
      organizer: true,
      organizer_token_id: issued.id,
    },
    brief: museOrganizerRedeemBrief(hubUrl, issued.redeem_code),
    note: "整理役の引換コードを指示書に載せました",
  };
}

/** 整理役の lease の準備: 別の clone を用意し、トークンを発行して台のファイルに置く */
export async function prepareOrganizerLease(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<PrepareResult> {
  if (!env.hubUrl) throw new Error("整理役のトークンの発行には Hub の URL が要ります");
  const kind = adapterKindOf(lease);
  // Muse は台のフォルダを持たないので、clone とファイルではなく引換コードで渡す
  const reason = organizerUnavailable(kind, lease.host?.id ?? null);
  if (reason) throw new Error(reason);
  if (organizerTokenMode(kind) === "redeem")
    return prepareMuseOrganizerLease(caps, lease, env.hubUrl);
  const src = projectWorkDirShell(lease);
  const name = src.split("/").pop() ?? "";
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`整理役用の clone の名前を作れません: ${src}`);
  }
  const base = requireBranchPolicy(lease.project.config, lease.project.id).base;
  const repoUrl = lease.project.repo ?? "";
  if (!repoUrl) throw new Error("整理役のプロジェクトに repo がありません");
  const dst = `${SERVED_WORKDIRS_DIR}/${name}-${lease.lease.id}`;
  const out = await runOnLeaseHost(caps, lease, organizerCloneScript(src, dst, base, repoUrl), {
    timeoutMs: 600_000,
  });
  const workdir = out.match(/QT_WORKDIR=(.*)/)?.[1]?.trim();
  if (!workdir || !WORKDIR_RE.test(workdir)) {
    throw new Error(`整理役用の clone を用意できませんでした: ${out.trim().slice(-300)}`);
  }
  let tokenId: string | null = null;
  try {
    const issued = (await hubPost(caps.fetch, env.hubUrl, "/v1/organizer/tokens", {
      lease_id: lease.lease.id,
      delivery: "direct",
    })) as { id?: unknown; token?: unknown };
    if (typeof issued.id !== "string" || typeof issued.token !== "string" || !issued.token) {
      throw new Error("整理役のトークンの発行の応答が読めませんでした");
    }
    tokenId = issued.id;
    const placed = await runOnLeaseHost(
      caps,
      lease,
      organizerTokenPlaceScript(lease.lease.task_id, kind),
      {
        timeoutMs: 60_000,
        stdin: issued.token,
      },
    );
    if (!placed.includes("QT_TOKEN_PLACED")) {
      throw new Error("整理役のトークンのファイルを置けませんでした");
    }
  } catch (err) {
    // 準備が途中で落ちたら、発行したトークンと clone を残さない
    if (tokenId) await revokeOrganizerToken(caps, env.hubUrl, tokenId).catch(() => undefined);
    await removeOrganizerHostFiles(caps, lease, workdir).catch(() => undefined);
    throw err;
  }
  return {
    external_ref: {
      organizer: true,
      prepared_workdir: workdir,
      organizer_token_id: tokenId,
      organizer_token_file: organizerTokenFileBrief(lease.lease.task_id, kind),
    },
    note: "整理役用の clone とトークンのファイルを用意しました",
  };
}

/** 整理役の lease の後片付け: トークンを必ず取り消し、ファイルと clone を消す */
export async function cleanupOrganizerLease(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<string | null> {
  const problems: string[] = [];
  const tokenId = lease.lease.external_ref?.organizer_token_id;
  if (typeof tokenId === "string" && tokenId) {
    if (!env.hubUrl) {
      problems.push("Hub の URL が無いため整理役のトークンを取り消せませんでした");
    } else {
      await revokeOrganizerToken(caps, env.hubUrl, tokenId).catch((err: unknown) => {
        problems.push(
          `整理役のトークンを取り消せませんでした: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }
  // Muse は台にファイルも clone も置いていないので、取り消しだけで終わる
  const mode = organizerTokenMode(adapterKindOf(lease));
  const noFiles = (!mode || mode === "redeem") && preparedWorkdirOf(lease) === null;
  if (!noFiles) {
    await removeOrganizerHostFiles(caps, lease, preparedWorkdirOf(lease)).catch((err: unknown) => {
      problems.push(
        `整理役のファイルと clone を消せませんでした: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
  if (problems.length > 0) throw new Error(problems.join(" / "));
  return noFiles
    ? "整理役のトークンを取り消しました"
    : "整理役のトークンを取り消し、ファイルと clone を消しました";
}
