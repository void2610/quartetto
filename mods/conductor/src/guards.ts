// ガード (7.2)。判定は純粋関数に寄せ、副作用 (パスの解決、verify の実行) は注入する。
// すべてのガードは register.ts で F-33 の .catch を付け、例外時は拒否する。
// FIX-23: モードは廃止し、判定は scope ごとの許可 (7.3) で行う。
import { type Authorization, type Scope, findAuthorization } from "./authorizations.js";

export type GuardDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "confirm"; reason: string };

const ALLOW: GuardDecision = { action: "allow" };
const deny = (reason: string): GuardDecision => ({ action: "deny", reason });

export interface GuardContext {
  authorizations: Authorization[];
  now: Date;
  /** G-11 で pnpm verify を実行する関数 */
  runVerify?: () => Promise<{ ok: boolean; stage: string; tail: string }>;
  /** DP-02 の場合だけ true。wrangler rollback を verify なしで許可する */
  dp02?: boolean;
  /** FIX-26 (G-06): repo (owner/name) → branch_policy の mode。session.start で Hub から引く */
  projectPolicies?: Record<string, "pr" | "direct">;
}

function hasScope(ctx: GuardContext, scope: Scope): Authorization | null {
  return findAuthorization(ctx.authorizations, scope, ctx.now);
}

/** 許可が無いときの拒否理由 (7.2): 引用で qt_authorize を呼ぶことを伝える */
function authorizeReason(scope: Scope, guard: string): string {
  return `許可がありません。人間の指示の原文を quote にして qt_authorize (scope: ${scope}) を呼ぶこと。指示がなければ人間に聞くこと (${guard})`;
}

export interface ToolCallLike {
  tool: string;
  input: Record<string, unknown>;
}

function inputString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value : "";
}

function bashCommand(call: ToolCallLike): string {
  return call.tool === "Bash" ? inputString(call.input, "command") : "";
}

/** コマンドの先頭の単語列 (環境変数の代入と sudo を除く) */
export function commandWords(command: string): string[] {
  const words = command.trim().split(/\s+/);
  const result: string[] = [];
  for (const w of words) {
    if (result.length === 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === "sudo")) continue;
    result.push(w);
  }
  return result;
}

// --- G-01: tool.list から取り除く ---
export const G01_REMOVED_TOOLS = [
  "mcp__claude-code-remote__request_computer_folder",
  // G-13 (FIX-22, R-31): PR は webhook で受けるため購読は取り除く
  "mcp__claude-code-remote__subscribe_pr_activity",
];

export function applyG01(tools: string[]): string[] {
  return tools.filter((t) => !G01_REMOVED_TOOLS.includes(t));
}

// --- G-02: 外部に影響する操作 ---
const REMOTE_SESSION_OPS = [
  "create_session",
  "send_message",
  "archive_session",
  "unarchive_session",
  "interrupt_session",
  "create_trigger",
  "update_trigger",
  "delete_trigger",
  "fire_trigger",
  "send_later",
  "confirm_repository_trust",
  "create_environment",
  "update_environment",
  "switch_environment",
  "request_credential",
  "add_repo",
];

const GMAIL_EXTERNAL = /(get_message|send_message)/i;
const CALENDAR_WRITE = /(create|update|delete|respond|rsvp)/i;

export function isExternalImpactTool(tool: string): boolean {
  if (/^qt_exec_(start|send|cancel)$/.test(tool)) return true;
  if (REMOTE_SESSION_OPS.some((op) => tool === `mcp__claude-code-remote__${op}`)) return true;
  if (/gmail/i.test(tool)) return GMAIL_EXTERNAL.test(tool);
  if (/calendar/i.test(tool)) return CALENDAR_WRITE.test(tool);
  return false;
}

export function checkG02(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  if (!isExternalImpactTool(call.tool)) return null;
  if (hasScope(ctx, "external")) return ALLOW;
  return deny(authorizeReason("external", "G-02"));
}

// --- G-03 / G-07: Bash の gh・ssh・wrangler d1 create ---
export function isQtMuseStatusCommand(command: string): boolean {
  const words = commandWords(command);
  // ssh <mac> qt-muse status ... (G-07: 読み取り)
  return words[0] === "ssh" && words.includes("qt-muse") && words.includes("status");
}

export function checkG03(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  const command = bashCommand(call);
  if (!command) return null;
  if (isQtMuseStatusCommand(command)) return ALLOW; // G-07
  const words = commandWords(command);
  const head = words[0] ?? "";
  const isWranglerD1Create = head === "wrangler" && words[1] === "d1" && words[2] === "create";
  if (head !== "gh" && head !== "ssh" && !isWranglerD1Create) return null;
  if (hasScope(ctx, "external")) return ALLOW;
  return deny(authorizeReason("external", "G-03"));
}

// --- G-04: Write / Edit (scope: write の許可がないとき、リポジトリ内は拒否) ---
// 対象がリポジトリ内かどうかは register.ts が $.vcs.detect で判定して渡す (FIX-12)
export function checkG04(
  call: ToolCallLike,
  ctx: GuardContext,
  targetInRepo: boolean | null,
): GuardDecision | null {
  if (!["Write", "Edit", "NotebookEdit"].includes(call.tool)) return null;
  const path = inputString(call.input, "file_path") || inputString(call.input, "notebook_path");
  if (!path) return null;
  if (path.includes("/scratchpad/") || path.endsWith("/scratchpad")) return ALLOW;
  if (hasScope(ctx, "write")) return null;
  if (targetInRepo) {
    return deny(authorizeReason("write", "G-04"));
  }
  return ALLOW;
}

// --- G-05: Bash (読み取り専用の許可リストは常に許可、それ以外は scope: write) ---
export function splitCommandSegments(command: string): string[] {
  return command
    .split(/\s*(?:\|\||&&|;|\|)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isReadOnlySegment(segment: string): boolean {
  if (segment.includes(">")) return false; // リダイレクトは書き込み
  let words = commandWords(segment);
  // npx / pnpm exec 経由は内側のコマンドで判定する
  if (words[0] === "npx") words = words.slice(1);
  else if (words[0] === "pnpm" && words[1] === "exec") words = words.slice(2);
  const joined = words.join(" ");
  if (/^git\s+(status|log|diff|show|fetch)(\s|$)/.test(joined)) return true;
  if (/^(ls|cat|head|tail|grep|rg|wc)(\s|$)/.test(joined)) return true;
  if (/^find(\s|$)/.test(joined) && !/(-delete|-exec)/.test(joined)) return true;
  if (/^wrangler\s+secret\s+list(\s|$)/.test(joined)) return true;
  if (/^wrangler\s+whoami(\s|$)/.test(joined)) return true;
  if (/^curl(\s|$)/.test(joined)) {
    // curl は GET だけ (データを送るオプションが無いこと)
    return !/(\s|^)(-X\s*(POST|PUT|DELETE|PATCH)|--data|-d\s|--form|-F\s)/.test(joined);
  }
  return false;
}

/** パイプ・&&・; でつないだものは、すべての節が読み取り専用のときだけ読み取り専用 */
export function isReadOnlyCommand(command: string): boolean {
  const segments = splitCommandSegments(command);
  return segments.length > 0 && segments.every(isReadOnlySegment);
}

export function checkG05(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  const command = bashCommand(call);
  if (!command) return null;
  if (isReadOnlyCommand(command)) return ALLOW;
  if (hasScope(ctx, "write")) return ALLOW;
  return deny(authorizeReason("write", "G-05"));
}

// --- G-06: direct のプロジェクトでは PR 作成を拒否 (R-35, FIX-26) ---
export function checkG06(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  if (call.tool !== "mcp__github__create_pull_request") return null;
  const repo = `${inputString(call.input, "owner")}/${inputString(call.input, "repo")}`;
  if (ctx.projectPolicies?.[repo] === "direct") {
    return deny(
      `direct のプロジェクト (${repo}) では PR を作りません。既定ブランチへ直接 push すること (G-06, R-35)`,
    );
  }
  return null;
}

// --- G-08: マージは常に拒否 (A-04) ---
// 先頭の語だけを見ると cd x && gh pr merge や gh api の merge で抜けるため、節ごとに見る
function isMergeSegment(segment: string): boolean {
  const joined = commandWords(segment).join(" ");
  if (/^gh\s+pr\s+merge(\s|$)/.test(joined)) return true;
  if (!/^gh\s+api(\s|$)/.test(joined)) return false;
  if (/\b(mergePullRequest|enablePullRequestAutoMerge)\b/.test(joined)) return true;
  return (
    /\/pulls\/\d+\/merge\b/.test(joined) && /(^|\s)(-X|--method)(\s+|=)?(PUT|POST)\b/i.test(joined)
  );
}

export function checkG08(call: ToolCallLike): GuardDecision | null {
  if (
    call.tool === "mcp__github__merge_pull_request" ||
    call.tool === "mcp__github__enable_pr_auto_merge"
  ) {
    return deny("PR のマージは人間が行います (G-08)");
  }
  const command = bashCommand(call);
  if (command && splitCommandSegments(command).some(isMergeSegment)) {
    return deny("PR のマージは人間が行います (G-08)");
  }
  return null;
}

// --- G-09 / G-11: push とデプロイ ---
export function isGitPushCommand(command: string): boolean {
  const words = commandWords(command);
  return words[0] === "git" && words[1] === "push";
}

function pushTarget(command: string): { branch: string | null; force: boolean } {
  const words = commandWords(command);
  const force = words.some(
    (w) => w === "--force" || w === "-f" || w.startsWith("--force-with-lease"),
  );
  const positional = words.slice(2).filter((w) => !w.startsWith("-"));
  // git push [remote] [refspec]
  const refspec = positional[1] ?? positional[0];
  let branch: string | null = null;
  if (refspec) {
    const dst = refspec.includes(":") ? refspec.split(":")[1] : refspec;
    branch = dst ?? null;
  }
  return { branch, force };
}

export function checkG09(call: ToolCallLike): GuardDecision | null {
  const command = bashCommand(call);
  if (!command || !isGitPushCommand(command)) return null;
  const { branch, force } = pushTarget(command);
  if (force) return deny("強制 push はできません (G-09, R-11)");
  if (branch !== null && branch !== "main") {
    return deny("quartetto では main 以外へ push しません (G-09, R-11)");
  }
  return null; // main への push は G-11 を通す
}

const DEPLOY_PATTERNS: RegExp[] = [
  /^pnpm\s+deploy:hub(\s|$)/,
  /^wrangler\s+deploy(\s|$)/,
  /^wrangler\s+d1\s+migrations\s+apply\b.*--remote/,
  /^wrangler\s+rollback(\s|$)/,
];

export function isDeployCommand(command: string): boolean {
  const words = commandWords(command);
  const joined = words.join(" ");
  if (isGitPushCommand(command)) return true;
  return DEPLOY_PATTERNS.some((re) => re.test(joined));
}

export async function checkG11(
  call: ToolCallLike,
  ctx: GuardContext,
): Promise<GuardDecision | null> {
  const command = bashCommand(call);
  if (!command || !isDeployCommand(command)) return null;
  if (!hasScope(ctx, "push_deploy")) {
    return deny(authorizeReason("push_deploy", "G-11"));
  }
  const words = commandWords(command).join(" ");
  if (/^wrangler\s+rollback/.test(words) && ctx.dp02) return ALLOW; // DP-02 の場合だけ verify なし
  if (!ctx.runVerify) {
    return deny("verify を実行できないため拒否します (G-11)");
  }
  const result = await ctx.runVerify();
  if (!result.ok) {
    return deny(
      `pnpm verify が ${result.stage} で失敗したため拒否します。出力の末尾: ${result.tail} (G-11)`,
    );
  }
  return ALLOW;
}

// --- G-10: 生成物の直接変更は拒否 (MR-01) ---
export function checkG10(call: ToolCallLike): GuardDecision | null {
  if (!["Write", "Edit", "NotebookEdit"].includes(call.tool)) return null;
  const path = inputString(call.input, "file_path") || inputString(call.input, "notebook_path");
  if (
    path.includes("/plugins/quartetto-conductor/") ||
    path.includes("/plugins/quartetto-worker/") ||
    path.includes("/plugins/")
  ) {
    return deny(
      "生成物は直接編集できません。mods/ のソースを直して pnpm build:mods を実行すること (G-10, MR-01)",
    );
  }
  return null;
}

// --- G-12: wrangler secret の書き込み系は常に拒否 (list は G-05 で許可) ---
export function checkG12(call: ToolCallLike): GuardDecision | null {
  const command = bashCommand(call);
  if (!command) return null;
  const words = commandWords(command);
  if (
    words[0] === "wrangler" &&
    words[1] === "secret" &&
    ["put", "delete", "bulk"].includes(words[2] ?? "")
  ) {
    return deny("wrangler secret は人間の手で設定すること (G-12)");
  }
  return null;
}

/** tool.call の入口: 同期ガードを順に適用する (G-11 は非同期のため別) */
export function checkToolCallSync(
  call: ToolCallLike,
  ctx: GuardContext,
  targetInRepo: boolean | null,
): GuardDecision {
  const checks: (GuardDecision | null)[] = [
    checkG12(call),
    checkG08(call),
    checkG10(call),
    checkG06(call, ctx),
    checkG09(call),
    checkG04(call, ctx, targetInRepo),
    checkG05(call, ctx),
  ];
  for (const decision of checks) {
    if (decision && decision.action !== "allow") return decision;
  }
  return ALLOW;
}

/** tool.check の入口: G-02 / G-03 (G-07 を含む) */
export function checkToolCheck(call: ToolCallLike, ctx: GuardContext): GuardDecision {
  return checkG03(call, ctx) ?? checkG02(call, ctx) ?? ALLOW;
}
