import { type LeaseWithContext, requireBranchPolicy } from "@quartetto/core/pure/executor";
import type { Caps } from "../caps.js";
import { localPaths, runOnLeaseHost } from "./workspace.js";

/** ブランチ名の slug をタスク名から作る。ASCII 化できない場合は lease 由来の固定値 */
export function branchSlug(lease: LeaseWithContext): string {
  const title = lease.task?.title ?? "";
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  if (slug) return slug;
  return `lease-${lease.lease.id
    .replace(/[^a-z0-9]/gi, "")
    .slice(-8)
    .toLowerCase()}`;
}

/** Mac 側のシェルで $base を決める。プロジェクトの branch_policy の base をそのまま使う (推し量らない) */
export function baseShell(policyBase: string): string {
  return `base="${policyBase}"`;
}

/** remote (origin) が無いリポジトリ (git と Diversion のローカル管理など) では pull しない (FIX-36) */
export function pullShell(git: string): string {
  // 親だけを進めると submodule が古い版のまま「未コミットの変更」に見え、閉じるときに止まる
  return `if [ -n "$(${git} remote)" ]; then ${git} pull --ff-only && { ${git} submodule update --init --recursive || true; }; fi`;
}

/**
 * R-38: 普段のフォルダなので、人間や前の Worker の書きかけを切り替えで巻き込まない (QT_DIRTY を出して止める)。
 * ただし作業ブランチ (base 以外) のままの書きかけは、止めた Worker の続きとしてそのまま引き継ぐ ($resume=1)
 */
export function dirtyCheckShell(git: string, branch: string): string[] {
  return [
    `changes=$(${git} status --porcelain | wc -l | tr -d " ")`,
    `cur=$(${git} rev-parse --abbrev-ref HEAD)`,
    "resume=0",
    `if [ "$changes" != 0 ]; then if [ "$cur" = "${branch}" ] && [ "${branch}" != "$base" ]; then resume=1; echo "QT_RESUME changes=$changes"; else echo "QT_DIRTY changes=$changes"; exit 0; fi; fi`,
  ];
}

/** 続きでなければ base を最新にしてから作業ブランチ (QT-BRANCH) へ移る。$base と $resume を使う */
export function branchSwitchShell(git: string, branch: string, makeBranch: boolean): string[] {
  return [
    'if [ "$resume" = 0 ]; then',
    ...(makeBranch
      ? [
          `${git} switch "$base"`,
          pullShell(git),
          // FIX-67: origin に同じ名前のブランチ (開いている PR の続き) があれば、その続きから始める
          `if [ -n "$(${git} remote)" ] && ${git} ls-remote --exit-code --heads origin "${branch}" >/dev/null 2>&1; then`,
          `  ${git} fetch origin "${branch}"`,
          `  if ${git} show-ref --verify --quiet "refs/heads/${branch}"; then ${git} switch "${branch}" && ${git} merge --ff-only "origin/${branch}"; else ${git} switch -c "${branch}" --track "origin/${branch}"; fi`,
          `  ${git} submodule update --init --recursive || true`,
          "else",
          `  ${git} switch -c "${branch}"`,
          "fi",
        ]
      : [`${git} switch "${branch}"`, pullShell(git)]),
    "fi",
  ];
}

/** 閉じるとき、作業ブランチを作った普段のフォルダを base に戻し、push 済みの作業ブランチを消す */
export function restoreBaseShell(lease: LeaseWithContext, git: string): string[] {
  // FIX-26: QT-PR が none では作業ブランチを作っていない (branch_created: false) ので base のまま
  const workBranch = lease.lease.external_ref?.branch;
  // 準備の段が用意した別の作業フォルダは、段の片付けがフォルダごと消すので base に戻さない
  const preparedWorkdir = lease.lease.external_ref?.prepared_workdir;
  if (
    preparedWorkdir ||
    typeof workBranch !== "string" ||
    !workBranch ||
    lease.lease.external_ref?.branch_created === false
  ) {
    return [];
  }
  return [
    baseShell(requireBranchPolicy(lease.project.config, lease.project.id).base),
    `${git} switch "$base" || { echo "作業フォルダを $base に戻せませんでした" >&2; exit 5; }`,
    // FIX-64: 作業ブランチの版のサブモジュールが残ると、次の起動が「未コミットの変更」で止まる
    `${git} submodule update --init --recursive || true`,
    // FIX-30 (3): push 済みの作業ブランチは git branch -d で消す。-d が統合不足で断る場合は残る (それが -d の役目)
    `if [ "${workBranch}" != "$base" ]; then ${git} branch -d "${workBranch}" || true; fi`,
  ];
}

/** 未 push の変更があれば、閉じずに作業フォルダをそのまま残す理由を返す (9.3) */
export async function unpushedWorkRefusal(
  caps: Caps,
  lease: LeaseWithContext,
): Promise<string | null> {
  const git = `git -C "${localPaths(lease).repoDir}"`;
  const check = await runOnLeaseHost(
    caps,
    lease,
    [
      `dirty=$(${git} status --porcelain 2>/dev/null | wc -l | tr -d " ")`,
      // remote が無いリポジトリはローカル管理なので、未 push のコミットとして数えない (FIX-36)
      `if [ -n "$(${git} remote)" ]; then unpushed=$(${git} rev-list --count HEAD --not --remotes 2>/dev/null || echo 0); else unpushed=0; fi`,
      `echo "dirty=$dirty unpushed=$unpushed"`,
    ].join("\n"),
  );
  const dirty = Number(check.match(/dirty=(\d+)/)?.[1] ?? 0);
  const unpushed = Number(check.match(/unpushed=(\d+)/)?.[1] ?? 0);
  if (dirty === 0 && unpushed === 0) return null;
  return `未 push の変更があるため、作業フォルダをそのまま残しました (未コミットの変更 ${dirty} 件、未 push のコミット ${unpushed} 件)。push してから閉じ直してください`;
}
