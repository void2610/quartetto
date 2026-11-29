// ガード (7.2)。人間の手を要する判定は置かず、機械で決まる規律だけを止める (例外時の拒否は register.ts の .catch)

export type GuardDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "confirm"; reason: string };

const ALLOW: GuardDecision = { action: "allow" };
const deny = (reason: string): GuardDecision => ({ action: "deny", reason });

export interface GuardContext {
  /** G-11 で pnpm verify を実行する関数 */
  runVerify?: () => Promise<{ ok: boolean; stage: string; tail: string }>;
  /** DP-02 の場合だけ true。wrangler rollback を verify なしで許可する */
  dp02?: boolean;
  /** FIX-26 (G-06): repo (owner/name) → branch_policy の mode。session.start で Hub から引く */
  projectPolicies?: Record<string, "pr" | "direct">;
  /** G-09・G-11: remote が sample-team/quartetto でないと分かった push・デプロイ先のフォルダ (コマンドに書かれた綴りのまま) */
  nonQuartettoDirs?: ReadonlySet<string>;
  /** G-14: Hub の active な lease の一覧。取れなければ例外を投げる */
  listActiveLeases?: () => Promise<ActiveLeaseSummary[]>;
}

export interface ActiveLeaseSummary {
  id: string;
  executor_id: string;
  task_id: string | null;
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

/** パイプ・&&・;・改行で区切った節 (G-08・G-09・G-11 で途中の節も見るため) */
export function splitCommandSegments(command: string): string[] {
  return command
    .split(/\s*(?:\|\||&&|;|\||\n)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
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
// 2>&1 や > out.log を push 先の名前と読まないよう、リダイレクトは引数から外す
function withoutRedirects(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (/^(\d*|&)?(>>?|<)$/.test(word)) {
      i++;
      continue;
    }
    if (/^(\d*|&)?(>>?|<)/.test(word)) continue;
    out.push(word);
  }
  return out;
}

/** 節が git push なら、push の引数を返す。git -C <dir> などの大域オプションは飛ばす */
function pushArgsOf(segment: string): string[] | null {
  const words = withoutRedirects(commandWords(segment));
  if (words[0] !== "git") return null;
  for (let i = 1; i < words.length; i++) {
    const word = words[i] ?? "";
    if (word === "-C" || word === "-c") {
      i++;
      continue;
    }
    if (word.startsWith("-")) continue;
    return word === "push" ? words.slice(i + 1) : null;
  }
  return null;
}

export function isGitPushCommand(command: string): boolean {
  return splitCommandSegments(command).some((segment) => pushArgsOf(segment) !== null);
}

function pushTarget(args: string[]): { branches: string[]; force: boolean } {
  // git push [remote] [refspec...]。+<refspec> も強制 push
  const refspecs = args.filter((w) => !w.startsWith("-")).slice(1);
  const force =
    args.some((w) => w === "--force" || w === "-f" || w.startsWith("--force-with-lease")) ||
    refspecs.some((r) => r.startsWith("+"));
  const branches = refspecs.map((r) => {
    const dst = r.includes(":") ? (r.split(":")[1] ?? "") : r;
    return dst.replace(/^\+/, "").replace(/^refs\/heads\//, "");
  });
  return { branches, force };
}

export function checkG09(call: ToolCallLike, ctx: GuardContext = {}): GuardDecision | null {
  const command = bashCommand(call);
  if (!command) return null;
  for (const { segment, dir } of segmentsWithDir(command)) {
    if (isOutsideQuartetto(dir, ctx)) continue;
    const args = pushArgsOf(segment);
    if (args === null) continue;
    const { branches, force } = pushTarget(args);
    if (force) return deny("強制 push はできません (G-09, R-11)");
    if (branches.some((b) => b !== "main")) {
      return deny("quartetto では main 以外へ push しません (G-09, R-11)");
    }
  }
  return null; // main への push は G-11 を通す
}

/** cd と git -C が決める作業フォルダ。決められない (変数・cd -・未指定) ときは null */
const UNKNOWN_DIR = Symbol("unknown-dir");
type Cwd = string | null | typeof UNKNOWN_DIR;

function unquote(word: string): string {
  return word.replace(/^(["'])(.*)\1$/, "$2");
}

function joinDir(base: string | null, dir: string): string {
  if (!base || dir.startsWith("/") || dir.startsWith("~")) return dir;
  return `${base.replace(/\/$/, "")}/${dir}`;
}

function cdTarget(segment: string, cwd: Cwd): Cwd | undefined {
  const words = commandWords(segment);
  if (words[0] !== "cd") return undefined;
  const arg = unquote(words[1] ?? "");
  if (!arg || arg === "-" || /[$`*]/.test(arg) || cwd === UNKNOWN_DIR) return UNKNOWN_DIR;
  return joinDir(cwd, arg);
}

function gitDirOf(segment: string): string | null {
  const words = commandWords(segment);
  if (words[0] !== "git") return null;
  for (let i = 1; i < words.length; i++) {
    if (words[i] === "-C") return unquote(words[i + 1] ?? "") || null;
    if (words[i] !== "-c" && !(words[i] ?? "").startsWith("-")) break;
    if (words[i] === "-c") i++;
  }
  return null;
}

/** 節ごとの対象フォルダ (コマンドに書かれた綴り)。決められない節は null */
export function segmentsWithDir(command: string): { segment: string; dir: string | null }[] {
  let cwd: Cwd = null;
  return splitCommandSegments(command).map((segment) => {
    const moved = cdTarget(segment, cwd);
    if (moved !== undefined) cwd = moved;
    let dir: Cwd = cwd;
    const c = gitDirOf(segment);
    if (c !== null) dir = /[$`*]/.test(c) || cwd === UNKNOWN_DIR ? UNKNOWN_DIR : joinDir(cwd, c);
    return { segment, dir: typeof dir === "string" ? dir : null };
  });
}

/** push・デプロイの対象フォルダ (綴りのまま)。register.ts が remote を調べる */
export function pushDeployDirs(command: string): string[] {
  const dirs = segmentsWithDir(command)
    .filter(({ segment }) => isDeploySegment(segment))
    .map(({ dir }) => dir);
  return [...new Set(dirs.filter((d): d is string => d !== null))];
}

function isOutsideQuartetto(dir: string | null, ctx: GuardContext): boolean {
  return dir !== null && (ctx.nonQuartettoDirs?.has(dir) ?? false);
}

const DEPLOY_PATTERNS: RegExp[] = [
  /^pnpm\s+deploy:hub(\s|$)/,
  /^wrangler\s+deploy(\s|$)/,
  /^wrangler\s+d1\s+migrations\s+apply\b.*--remote/,
  /^wrangler\s+rollback(\s|$)/,
];

function isDeploySegment(segment: string): boolean {
  if (pushArgsOf(segment) !== null) return true;
  const joined = commandWords(segment).join(" ");
  return DEPLOY_PATTERNS.some((re) => re.test(joined));
}

export function isDeployCommand(command: string): boolean {
  return splitCommandSegments(command).some(isDeploySegment);
}

/** G-11: push とデプロイの前に pnpm verify を通す (R-21)。人間の許可は要らない */
export async function checkG11(
  call: ToolCallLike,
  ctx: GuardContext,
): Promise<GuardDecision | null> {
  const command = bashCommand(call);
  const deploys = command
    ? segmentsWithDir(command)
        .filter(({ segment, dir }) => isDeploySegment(segment) && !isOutsideQuartetto(dir, ctx))
        .map(({ segment }) => segment)
    : [];
  if (deploys.length === 0) return null;
  const rollbackOnly = deploys.every((s) => /^wrangler\s+rollback/.test(commandWords(s).join(" ")));
  if (rollbackOnly && ctx.dp02) return ALLOW; // DP-02 の場合だけ verify なし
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

// --- G-12: wrangler secret の書き込み系は常に拒否 ---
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

// --- G-14: Worker の作業中は Conductor を起動し直さない (MU-17) ---
const CONDUCTOR_LAUNCHD_LABEL = "org.nixos.quartetto-conductor";
const CONDUCTOR_PLUGIN = "quartetto-conductor";
const LAUNCHCTL_RESTARTS = ["kickstart", "bootout", "kill", "unload", "stop", "remove"];
const PLUGIN_CHANGES = ["install", "i", "uninstall", "remove", "update", "enable", "disable"];

function baseName(word: string): string {
  return word.split("/").pop() ?? word;
}

function isConductorRestartSegment(segment: string): boolean {
  const words = commandWords(segment).map(unquote);
  const head = baseName(words[0] ?? "");
  if (head === "launchctl" && LAUNCHCTL_RESTARTS.includes(words[1] ?? "")) {
    return words.slice(2).some((w) => w.includes(CONDUCTOR_LAUNCHD_LABEL));
  }
  if (head === "claude" && words[1] === "plugin" && PLUGIN_CHANGES.includes(words[2] ?? "")) {
    return words
      .slice(3)
      .some((w) => w === CONDUCTOR_PLUGIN || w.startsWith(`${CONDUCTOR_PLUGIN}@`));
  }
  return false;
}

export function isConductorRestartCommand(command: string): boolean {
  return splitCommandSegments(command).some(isConductorRestartSegment);
}

export async function checkG14(
  call: ToolCallLike,
  ctx: GuardContext,
): Promise<GuardDecision | null> {
  const command = bashCommand(call);
  if (!command || !isConductorRestartCommand(command)) return null;
  if (!ctx.listActiveLeases) {
    return deny("Hub の lease を確かめられないため、Conductor の起動し直しを拒否します (G-14)");
  }
  let leases: ActiveLeaseSummary[];
  try {
    leases = await ctx.listActiveLeases();
  } catch (err) {
    return deny(
      `Hub に届かず lease を確かめられないため、Conductor の起動し直しを拒否します: ${String(err)} (G-14)`,
    );
  }
  if (leases.length === 0) return ALLOW;
  const list = leases
    .map((l) => `${l.id}（${l.executor_id}、タスク ${l.task_id ?? "なし"}）`)
    .join("、");
  return deny(
    `Worker の作業中は Conductor を起動し直せません。active な lease: ${list}。作業を見届けて lease を返してから行うこと (G-14)`,
  );
}

/** tool.call の入口: 同期ガードを順に適用する (G-11 は非同期のため別) */
export function checkToolCallSync(call: ToolCallLike, ctx: GuardContext): GuardDecision {
  const checks: (GuardDecision | null)[] = [
    checkG12(call),
    checkG08(call),
    checkG10(call),
    checkG06(call, ctx),
    checkG09(call, ctx),
  ];
  for (const decision of checks) {
    if (decision && decision.action !== "allow") return decision;
  }
  return ALLOW;
}
