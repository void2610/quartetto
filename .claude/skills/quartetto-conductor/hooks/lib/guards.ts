// ガード (7.2)。判定は純粋関数に寄せ、副作用 (パスの解決、verify の実行) は注入する。
// すべてのガードは register.ts で F-33 の .catch を付け、例外時は拒否する。
import { type Grant, type Mode, findGrant } from "./modes.js";

export type GuardDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "confirm"; reason: string };

const ALLOW: GuardDecision = { action: "allow" };
const deny = (reason: string): GuardDecision => ({ action: "deny", reason });
const confirm = (reason: string): GuardDecision => ({ action: "confirm", reason });

export interface GuardContext {
  mode: Mode;
  grants: Grant[];
  now: Date;
  /** リポジトリのルート (G-04)。未指定なら G-04 は判定しない */
  repoRoot?: string;
  /** G-11 で pnpm verify を実行する関数 (build モードのみ呼ばれる) */
  runVerify?: () => Promise<{ ok: boolean; stage: string; tail: string }>;
  /** DP-02 の場合だけ true。wrangler rollback を verify なしで許可する */
  dp02?: boolean;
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
export const G01_REMOVED_TOOLS = ["mcp__claude-code-remote__request_computer_folder"];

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

const GMAIL_WRITE = /(send|reply|forward|delete|trash|remove)/i;
const CALENDAR_WRITE = /(create|update|delete|respond|rsvp)/i;

export function isExternalImpactTool(tool: string): boolean {
  if (/^qt_exec_(start|send|cancel)$/.test(tool)) return true;
  if (REMOTE_SESSION_OPS.some((op) => tool === `mcp__claude-code-remote__${op}`)) return true;
  if (/gmail/i.test(tool)) return GMAIL_WRITE.test(tool);
  if (/calendar/i.test(tool)) return CALENDAR_WRITE.test(tool);
  return false;
}

export function checkG02(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  if (!isExternalImpactTool(call.tool)) return null;
  const grant = findGrant(ctx.grants, call.tool, ctx.now);
  if (grant) return ALLOW;
  return confirm(`未許可の外部操作です。人間に /qt-allow ${call.tool} を依頼すること (G-02)`);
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
  const grant = findGrant(ctx.grants, "Bash", ctx.now);
  if (grant) return ALLOW;
  return confirm("未許可の外部操作です。人間に /qt-allow Bash を依頼すること (G-03)");
}

// --- G-04: think モードでの Write / Edit (リポジトリ内は拒否) ---
export function checkG04(
  call: ToolCallLike,
  ctx: GuardContext,
  resolvedPath: string | null,
): GuardDecision | null {
  if (ctx.mode !== "think") return null;
  if (!["Write", "Edit", "NotebookEdit"].includes(call.tool)) return null;
  const path = inputString(call.input, "file_path") || inputString(call.input, "notebook_path");
  if (!path) return null;
  if (path.includes("/scratchpad/") || path.endsWith("/scratchpad")) return ALLOW;
  if (resolvedPath && ctx.repoRoot && resolvedPath.startsWith(`${ctx.repoRoot}/`)) {
    return deny(
      "think モードではリポジトリ内への書き込みはできません。/qt-mode build で切り替えること (G-04)",
    );
  }
  return ALLOW;
}

// --- G-05: think モードでの Bash (読み取り専用の許可リスト) ---
const READONLY_PATTERNS: RegExp[] = [
  /^git\s+(status|log|diff|show)(\s|$)/,
  /^ls(\s|$)/,
  /^cat\s/,
  /^head\s/,
  /^tail\s/,
  /^grep\s/,
  /^rg\s/,
  /^wc\s/,
  /^find\s/,
];

export function checkG05(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  if (ctx.mode !== "think") return null;
  const command = bashCommand(call);
  if (!command) return null;
  const trimmed = command.trim();
  if (/^find\s/.test(trimmed) && /(-delete|-exec)/.test(trimmed)) {
    return deny("think モードでは find の -delete / -exec は使えません (G-05)");
  }
  if (READONLY_PATTERNS.some((re) => re.test(trimmed))) return ALLOW;
  return deny(
    "think モードでは読み取り専用のコマンドだけが使えます。/qt-mode build で切り替えること (G-05)",
  );
}

// --- G-06: quartetto への PR 作成は拒否 (R-10) ---
export function checkG06(call: ToolCallLike): GuardDecision | null {
  if (call.tool !== "mcp__github__create_pull_request") return null;
  const repo = `${inputString(call.input, "owner")}/${inputString(call.input, "repo")}`;
  if (repo === "sample-team/quartetto") {
    return deny("quartetto への PR は作りません。main へ直接 push すること (G-06, R-10)");
  }
  return null;
}

// --- G-08: マージは常に拒否 (A-04) ---
export function checkG08(call: ToolCallLike): GuardDecision | null {
  if (
    call.tool === "mcp__github__merge_pull_request" ||
    call.tool === "mcp__github__enable_pr_auto_merge"
  ) {
    return deny("PR のマージは人間が行います (G-08)");
  }
  const command = bashCommand(call);
  if (command && /^gh\s+pr\s+merge(\s|$)/.test(commandWords(command).join(" "))) {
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
  if (ctx.mode === "think") {
    return deny(
      "think モードでは push とデプロイはできません。/qt-mode build で切り替えること (G-11)",
    );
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
    path.includes(".claude/skills/quartetto-conductor/") ||
    path.includes("/plugins/quartetto-worker/") ||
    path.includes("/plugins/")
  ) {
    return deny(
      "生成物は直接編集できません。mods/ のソースを直して pnpm build:mods を実行すること (G-10, MR-01)",
    );
  }
  return null;
}

// --- G-12: wrangler secret は常に拒否 ---
export function checkG12(call: ToolCallLike): GuardDecision | null {
  const command = bashCommand(call);
  if (!command) return null;
  const words = commandWords(command);
  if (words[0] === "wrangler" && words[1] === "secret") {
    return deny("秘密情報の値は人間が入力します (G-12)");
  }
  return null;
}

/** tool.call の入口: 同期ガードを順に適用する (G-11 は非同期のため別) */
export function checkToolCallSync(
  call: ToolCallLike,
  ctx: GuardContext,
  resolvedPath: string | null,
): GuardDecision {
  const checks: (GuardDecision | null)[] = [
    checkG12(call),
    checkG08(call),
    checkG10(call),
    checkG06(call),
    checkG09(call),
    checkG04(call, ctx, resolvedPath),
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
