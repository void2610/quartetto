// ガード (7.2)。人間の手を要する判定は置かず、機械で決まる規律だけを止める (例外時の拒否は register.ts の .catch)
import { type MergeGrant, type PrRef, extractPrRefs, isMergeGranted } from "./merge-grant.js";

export type GuardDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "confirm"; reason: string };

const ALLOW: GuardDecision = { action: "allow" };
const deny = (reason: string): GuardDecision => ({ action: "deny", reason });

export interface GuardContext {
  /** G-11 で rev (既定は HEAD) の CI verify を確かめる関数 */
  runVerify?: (
    rev?: string,
  ) => Promise<{ ok: boolean; stage: string; tail: string; refusal?: string }>;
  /** DP-02 の場合だけ true。wrangler rollback を verify なしで許可する */
  dp02?: boolean;
  /** FIX-26 (G-06): repo (owner/name) → branch_policy の mode。session.start で Hub から引く */
  projectPolicies?: Record<string, "pr" | "direct">;
  /** G-09・G-11: remote が sample-team/quartetto でないと分かった push・デプロイ先のフォルダ (コマンドに書かれた綴りのまま) */
  nonQuartettoDirs?: ReadonlySet<string>;
  /** G-15: Claude の契約枠の使用量の水準と、その数字 */
  usageLevel?: "ok" | "save" | "stop";
  usageText?: string;
  /** G-15: Claude の契約枠を使う executor の id */
  claudeExecutorIds?: readonly string[];
  /** G-08: 人間が「マージしろ」と言いつけた PR (register.ts がマージのときだけ Hub の Console の会話から求める) */
  mergeGrant?: MergeGrant | null;
  /** G-15: 人間が Claude の Worker を言いつけてから、この時刻 (ms) までは G-15 を通す */
  usageGrantedUntil?: number | null;
  /** G-08 の時刻の比べに使ういまの時刻 (ms)。省略時は Date.now() */
  nowMs?: number;
  /** G-20: セッションの作業コピーの root (register.ts が session.start で記録したもの) */
  sessionRoot?: string | null;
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
// 先頭の語だけを見ると cd x && gh pr create や gh api で抜けるため、G-08 と同じく節ごとに見る
const QUARTETTO_REPO = "sample-team/quartetto";

/** 節が PR を作るなら、その repo (-R / --repo / API のパス)。repo が書かれていなければ ""、PR 作成でなければ null */
function prCreateRepoOf(segment: string): string | null {
  const words = withoutRedirects(commandWords(segment));
  const joined = words.join(" ");
  if (/^gh\s+pr\s+create(\s|$)/.test(joined)) {
    for (let i = 0; i < words.length; i++) {
      const w = words[i] ?? "";
      if (w === "-R" || w === "--repo") return unquote(words[i + 1] ?? "");
      const m = /^(?:--repo=|-R=?)(.+)$/.exec(w);
      if (m) return unquote(m[1] ?? "");
    }
    return "";
  }
  if (!/^gh\s+api(\s|$)/.test(joined)) return null;
  if (/\bcreatePullRequest\b/.test(joined)) return "";
  const path = /(?:^|\s)["']?\/?repos\/([^/\s"']+\/[^/\s"']+)\/pulls["']?(?=\s|$)/.exec(joined);
  if (!path) return null;
  // gh api は -f / -F / --input を付けると既定で POST になる
  const post =
    /(?:^|\s)(-X|--method)(\s+|=)?POST\b/i.test(joined) ||
    (!/(?:^|\s)(-X|--method)/i.test(joined) &&
      /(?:^|\s)(-f|-F|--field|--raw-field|--input)\b/.test(joined));
  return post ? (path[1] ?? "") : null;
}

/** PR を作る節か (対象フォルダの remote を調べるのにも使う) */
export function isPrCreateSegment(segment: string): boolean {
  return prCreateRepoOf(segment) !== null;
}

export function checkG06(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  const policies = ctx.projectPolicies;
  const denied = (repo: string) =>
    deny(
      `direct のプロジェクト (${repo}) では PR を作りません。既定ブランチへ直接 push すること (G-06, R-35)`,
    );
  if (call.tool === "mcp__github__create_pull_request") {
    const repo = `${inputString(call.input, "owner")}/${inputString(call.input, "repo")}`;
    return policies?.[repo] === "direct" ? denied(repo) : null;
  }
  const command = bashCommand(call);
  if (!command) return null;
  for (const { segment, dir } of segmentsWithDir(command)) {
    const written = prCreateRepoOf(segment);
    if (written === null) continue;
    // repo の指定が無ければ cd 先の remote で決め、quartetto でないと分かったフォルダだけ通す (GraphQL も同じ扱い)
    const repo = written || (isOutsideQuartetto(dir, ctx) ? "" : QUARTETTO_REPO);
    if (repo && policies?.[repo] === "direct") return denied(repo);
  }
  return null;
}

// --- G-08: マージは拒否 (A-04)。人間が「マージしろ」と言った後のしばらくだけ通す ---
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

/** マージをする呼び出しか (G-08 の対象)。人間の言いつけを Hub に問い合わせるかを決めるのにも使う */
export function isMergeCall(call: ToolCallLike): boolean {
  if (
    call.tool === "mcp__github__merge_pull_request" ||
    call.tool === "mcp__github__enable_pr_auto_merge"
  ) {
    return true;
  }
  const command = bashCommand(call);
  return Boolean(command && splitCommandSegments(command).some(isMergeSegment));
}

// 値を取る gh pr merge の旗。値を PR の指し先と読まないよう飛ばす
const GH_MERGE_VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "-b",
  "--body",
  "-F",
  "--body-file",
  "-t",
  "--subject",
  "-A",
  "--author-email",
  "--match-head-commit",
]);

/** 指し先の repo を決められないとき repo は null、番号を決められないとき number は null */
interface MergeTarget {
  repo: string | null;
  number: number | null;
  written: string;
}

function mergeTargetOfSegment(
  segment: string,
  dir: string | null,
  unknownDir: boolean,
  ctx: GuardContext,
): MergeTarget {
  const words = withoutRedirects(commandWords(segment)).map(unquote);
  const joined = words.join(" ");
  const api = /\/?repos\/([^/\s]+\/[^/\s]+)\/pulls\/(\d+)\/merge\b/.exec(joined);
  if (api) return { repo: api[1] ?? null, number: Number(api[2]), written: segment };
  if (!/^gh\s+pr\s+merge(\s|$)/.test(joined)) return { repo: null, number: null, written: segment };
  let repo: string | null = null;
  let arg: string | null = null;
  for (let i = 3; i < words.length; i++) {
    const w = words[i] ?? "";
    if (GH_MERGE_VALUE_FLAGS.has(w)) {
      if (w === "-R" || w === "--repo") repo = words[i + 1] ?? null;
      i++;
      continue;
    }
    const flag = /^(?:--repo=|-R=?)(.+)$/.exec(w);
    if (flag) repo = flag[1] ?? null;
    else if (!w.startsWith("-") && arg === null) arg = w;
  }
  const url = arg ? extractPrRefs(arg)[0] : undefined;
  if (url?.repo) return { repo: url.repo, number: url.number, written: segment };
  const number = arg && /^#?\d+$/.test(arg) ? Number(arg.replace("#", "")) : null;
  // repo の指定が無ければ cd 先で決め、quartetto でないと分かったフォルダと決められないフォルダは repo 不明にする
  if (!repo && !unknownDir && !isOutsideQuartetto(dir, ctx)) repo = QUARTETTO_REPO;
  return { repo, number, written: segment };
}

/** マージの呼び出しが指す PR (呼び出しの中のマージすべて) */
export function mergeTargets(call: ToolCallLike, ctx: GuardContext = {}): MergeTarget[] {
  if (
    call.tool === "mcp__github__merge_pull_request" ||
    call.tool === "mcp__github__enable_pr_auto_merge"
  ) {
    const owner = inputString(call.input, "owner");
    const name = inputString(call.input, "repo");
    const raw = call.input.pullNumber ?? call.input.pull_number ?? call.input.number;
    const number = Number(raw);
    return [
      {
        repo: owner && name ? `${owner}/${name}` : null,
        number: Number.isInteger(number) && number > 0 ? number : null,
        written: call.tool,
      },
    ];
  }
  const command = bashCommand(call);
  if (!command) return [];
  return segmentsWithDir(command)
    .filter(({ segment }) => isMergeSegment(segment))
    .map(({ segment, dir, unknownDir }) => mergeTargetOfSegment(segment, dir, unknownDir, ctx));
}

const prName = (r: PrRef): string => `${r.repo ?? ""}#${r.number}`;

export function checkG08(call: ToolCallLike, ctx: GuardContext = {}): GuardDecision | null {
  if (!isMergeCall(call)) return null;
  const now = ctx.nowMs ?? Date.now();
  const grant = ctx.mergeGrant ?? { prs: [], unresolvedUntil: null };
  const live = grant.prs.filter((g) => now < g.until);
  for (const target of mergeTargets(call, ctx)) {
    if (target.repo && target.number !== null) {
      const ref = { repo: target.repo, number: target.number };
      if (isMergeGranted(grant, ref, now)) continue;
      if (live.length > 0) {
        return deny(
          `人間がマージを言いつけたのは ${live.map(prName).join("、")} です。${prName(ref)} は言いつけに入っていないので、マージは人間が行います (G-08)`,
        );
      }
    } else if (live.length > 0) {
      return deny(
        `マージする PR を決められません (${target.written})。gh pr merge <番号> --repo owner/name か repos/owner/name/pulls/<番号>/merge の形で書いてください (G-08)`,
      );
    }
    if (grant.unresolvedUntil !== null && now < grant.unresolvedUntil) {
      return deny(
        "人間の「マージしろ」がどの PR を指すか、言いつけにも直前の Console の返事にも PR が無いので決められません。どの PR かを Console で人間に聞き返してください (G-08)",
      );
    }
    return deny(
      "PR のマージは人間が行います。人間が Console で PR を指して「マージしろ」と言った後の1時間だけ、その PR を Conductor がマージできます (G-08)",
    );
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

/** git のサブコマンド (git -C <dir> commit なら commit)。git でなければ null */
function gitSubcommandOf(segment: string): string | null {
  const words = withoutRedirects(commandWords(segment));
  if (words[0] !== "git") return null;
  for (let i = 1; i < words.length; i++) {
    const word = words[i] ?? "";
    if (word === "-C" || word === "-c") {
      i++;
      continue;
    }
    if (word.startsWith("-")) continue;
    return word;
  }
  return null;
}

/** HEAD を動かす git の操作。同じ呼び出しの push・デプロイは、動かす前の HEAD で確かめられてしまう */
const HEAD_MOVING_GIT = new Set([
  "commit",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "reset",
  "pull",
  "am",
  "checkout",
  "switch",
]);

export function isGitPushCommand(command: string): boolean {
  return splitCommandSegments(command).some((segment) => pushArgsOf(segment) !== null);
}

/** push で送るコミット。refspec の送り元を返し、refspec が無ければ HEAD (削除だけの refspec は除く) */
function pushSources(args: string[]): string[] {
  const refspecs = args.filter((w) => !w.startsWith("-")).slice(1);
  if (refspecs.length === 0) return ["HEAD"];
  return refspecs
    .map((r) => (r.includes(":") ? (r.split(":")[0] ?? "") : r).replace(/^\+/, ""))
    .filter((src) => src !== "");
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
/** ssh で別の機械に渡すコマンド (ssh の後のクォートの中) を空にする。手元の作業フォルダの push・デプロイではないため */
export function withoutRemoteCommands(command: string): string {
  return command.replace(
    /\bssh\b[^'"\n;&|]*?(['"])(?:\\.|(?!\1)[\s\S])*\1/g,
    (m: string, q: string) => `${m.slice(0, m.indexOf(q))}''`,
  );
}

export function segmentsWithDir(
  command: string,
): { segment: string; dir: string | null; unknownDir: boolean }[] {
  let cwd: Cwd = null;
  return splitCommandSegments(withoutRemoteCommands(command)).map((segment) => {
    const moved = cdTarget(segment, cwd);
    if (moved !== undefined) cwd = moved;
    let dir: Cwd = cwd;
    const c = gitDirOf(segment);
    if (c !== null) dir = /[$`*]/.test(c) || cwd === UNKNOWN_DIR ? UNKNOWN_DIR : joinDir(cwd, c);
    return { segment, dir: typeof dir === "string" ? dir : null, unknownDir: dir === UNKNOWN_DIR };
  });
}

/** push・デプロイ・PR の作成とマージの対象フォルダ (綴りのまま)。register.ts が remote を調べる */
export function pushDeployDirs(command: string): string[] {
  const dirs = segmentsWithDir(command)
    .filter(
      ({ segment }) =>
        isDeploySegment(segment) || isPrCreateSegment(segment) || isMergeSegment(segment),
    )
    .map(({ dir }) => dir);
  return [...new Set(dirs.filter((d): d is string => d !== null))];
}

function isOutsideQuartetto(dir: string | null, ctx: GuardContext): boolean {
  return dir !== null && (ctx.nonQuartettoDirs?.has(dir) ?? false);
}

const DEPLOY_PATTERNS: RegExp[] = [
  // package.json の deploy・deploy:hub・deploy:console (run の有無を問わない)
  /^(run\s+)?deploy(:[\w-]+)?(\s|$)/,
  /^wrangler\s+deploy(\s|$)/,
  /^wrangler\s+d1\s+migrations\s+apply\b.*--remote/,
  /^wrangler\s+rollback(\s|$)/,
];

const PNPM_VALUE_FLAGS = new Set(["--filter", "-F", "-C", "--dir"]);

/** npx・pnpm・npm (--filter などのフラグと exec・dlx を含む) の前置きを外した、実際に動くコマンドの語 */
function deployWords(segment: string): string {
  const words = commandWords(segment);
  let i = 0;
  if (words[0] === "npx") i = 1;
  else if (words[0] === "pnpm" || words[0] === "npm") {
    i = 1;
    while (i < words.length && words[i]?.startsWith("-")) {
      i += PNPM_VALUE_FLAGS.has(words[i] ?? "") ? 2 : 1;
    }
    if (words[i] === "exec" || words[i] === "dlx") i += 1;
  }
  return words.slice(i).join(" ");
}

function isDeploySegment(segment: string): boolean {
  if (pushArgsOf(segment) !== null) return true;
  const words = deployWords(segment);
  return DEPLOY_PATTERNS.some((re) => re.test(words));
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
  const movesHead = splitCommandSegments(command ?? "").some((segment) =>
    HEAD_MOVING_GIT.has(gitSubcommandOf(segment) ?? ""),
  );
  if (movesHead) {
    return deny(
      "コミットなど HEAD を動かす git の操作と、push・デプロイを同じ呼び出しにしない。先に HEAD を動かし、push・デプロイは次の呼び出しで行うこと (G-11)",
    );
  }
  const rollbackOnly = deploys.every((s) => /^wrangler\s+rollback/.test(deployWords(s)));
  if (rollbackOnly && ctx.dp02) return ALLOW; // DP-02 の場合だけ verify なし
  if (!ctx.runVerify) {
    return deny("verify を実行できないため拒否します (G-11)");
  }
  // push は送るコミットを、デプロイは作業ツリーの HEAD を確かめる
  const revs = new Set<string>();
  for (const segment of deploys) {
    const args = pushArgsOf(segment);
    for (const rev of args === null ? ["HEAD"] : pushSources(args)) revs.add(rev);
  }
  for (const rev of revs) {
    const result = await ctx.runVerify(rev);
    if (!result.ok) {
      if (result.refusal) return deny(`${result.refusal} (G-11)`);
      return deny(
        `pnpm verify が ${result.stage} で失敗したため拒否します。出力の末尾: ${result.tail} (G-11)`,
      );
    }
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

// --- G-15: 使用量が節約の水準なら、新しい Claude の Worker を立てない ---
export function checkG15(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  if (!/qt_exec_start$/.test(call.tool)) return null;
  const level = ctx.usageLevel ?? "ok";
  if (level === "ok") return null;
  // executor を省くと候補順に Claude の Worker が選ばれうるので、それも止める
  const executor = inputString(call.input, "agent_id") || inputString(call.input, "executor_id");
  if (executor && !(ctx.claudeExecutorIds ?? []).includes(executor)) return null;
  if (ctx.usageGrantedUntil && (ctx.nowMs ?? Date.now()) < ctx.usageGrantedUntil) return null;
  const where = level === "stop" ? "上限の手前" : "節約の水準";
  return deny(
    `Claude の使用量が${where}です（${ctx.usageText ?? ""}）。新しい作業は Muse（agent_id: "muse"）に渡してください。人間が Console で「Claude で進めろ」と言った後の1時間と、「使用量は気にするな」と言った後の12時間は通ります (G-15)`,
  );
}

// --- G-16: エージェントを下ろした時点で子ごと殺され当てる途中で止まるので、Conductor の子として走らせない ---
const REBUILD_ACTIONS = ["switch", "activate"];
const UNLOAD_ACTIONS = ["bootout", "unload", "remove", "disable"];
const G16_REASON =
  "Conductor の子として darwin-rebuild switch・activate や quartetto のエージェント（Conductor・見張り・中継エージェント）を下ろす launchctl を走らせると、Conductor が見張りごと下りたまま戻らず、人間が ssh して起こし直す羽目になります。ラベルを変数で渡す下ろしや、下ろす中身を持つスクリプトを書いて別の仕事として流すのも同じです。mod を当てるなら docs/operations.md の「起動し直す前の確かめ」を済ませてから scripts/apply-nix-config.sh <flake の target> で当て、止めろと言われたら指された手出しだけを止めること (G-16)";

/** launchctl の下ろしが quartetto のエージェントか、どれを下ろすか読めない (変数の) ものか */
function unloadsQuartettoAgent(line: string): boolean {
  const words = line.split(/\s+/);
  const at = words.findIndex((w) => w.split("/").pop() === "launchctl");
  if (at < 0 || !UNLOAD_ACTIONS.includes(words[at + 1] ?? "")) return false;
  // gui/$(id -u) や $UID のような利用者の番号は変数でもよい。読めないのはラベルの変数だけ
  const targets = words
    .slice(at + 2)
    .join(" ")
    .replace(/\$\(id -u\)|\$\{?(uid|UID)\}?/g, "");
  return targets.includes("quartetto") || targets.includes("$");
}

function writtenText(call: ToolCallLike): string {
  const path = inputString(call.input, "file_path");
  if (path.endsWith(".md")) return "";
  if (call.tool === "Write") return inputString(call.input, "content");
  if (call.tool === "Edit") return inputString(call.input, "new_string");
  return "";
}

export function checkG16(call: ToolCallLike): GuardDecision | null {
  const command = bashCommand(call);
  for (const segment of command ? splitCommandSegments(command) : []) {
    const words = segment.split(/\s+/);
    const rebuild = words.findIndex((w) => w.split("/").pop() === "darwin-rebuild");
    const rebuilds =
      rebuild >= 0 && words.slice(rebuild + 1).some((w) => REBUILD_ACTIONS.includes(w));
    if (rebuilds || unloadsQuartettoAgent(segment)) return deny(G16_REASON);
  }
  if (writtenText(call).split("\n").some(unloadsQuartettoAgent)) return deny(G16_REASON);
  return null;
}

// --- G-17: Claude の Worker は Conductor と使用量を取り合うので、Muse にできない作業にだけ使う ---
export function checkG17(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  if (!/qt_exec_start$/.test(call.tool)) return null;
  const executor = inputString(call.input, "agent_id") || inputString(call.input, "executor_id");
  if (executor && !(ctx.claudeExecutorIds ?? []).includes(executor)) return null;
  if (inputString(call.input, "claude_reason").trim()) return null;
  return deny(
    'Worker はまず Muse（agent_id: "muse"）に渡します。Mac や Windows の上でしかできない（Unity・UE・実機・その台の手元の道具）、人間が Claude の Worker を名指しした、のように Muse にできない理由があるときだけ、claude_reason にその理由を書いて呼び直してください。agent_id を省くと Claude の Worker が選ばれうるので、Muse なら agent_id: "muse" を書いてください (G-17)',
  );
}

// --- G-18: Conductor の裏のエージェントは、会話を引き継がず軽いモデルで走らせる ---
const G18_MODELS = ["sonnet", "haiku"];
export function checkG18(call: ToolCallLike): GuardDecision | null {
  if (call.tool !== "Agent") return null;
  if (inputString(call.input, "subagent_type") === "fork") {
    return deny(
      'Conductor の会話をまるごと引き継ぐ fork は、呼び出しのたびにその大きな会話を読み直して使用量を食うので使いません。subagent_type を外し（または general-purpose・Explore にし）、要る文脈だけを prompt に書いて、model: "sonnet"（軽い調べ物は "haiku"）で呼び直してください (G-18)',
    );
  }
  const model = inputString(call.input, "model").toLowerCase();
  if (G18_MODELS.some((m) => model.includes(m))) return null;
  return deny(
    '裏のエージェントは、model を省くと Conductor と同じ重いモデルで走ります。model: "sonnet"（軽い調べ物は "haiku"）を付けて呼び直してください (G-18)',
  );
}

// --- G-19: ssh のセッションではログインキーチェーンが使えず署名が errSecInternalComponent で落ちるので、qt-gui-run で流す ---
// 署名を伴わない問い合わせ (版・一覧・設定の表示) と、署名を切ったビルドは通す
const XCODEBUILD_UNSIGNED =
  /(^|\s)(-version|-list|-showBuildSettings|-showsdks|-showdestinations|-help)(\s|$)|CODE_SIGNING_ALLOWED=NO/;

export function checkG19(call: ToolCallLike): GuardDecision | null {
  const command = bashCommand(call);
  if (!command || !/\bssh\b/.test(command) || !/\bxcodebuild\b/.test(command)) return null;
  if (/\bqt-gui-run\b/.test(command)) return null;
  const invocations = command.split(/\bxcodebuild\b/).slice(1);
  const signs = invocations.some(
    (rest) => !XCODEBUILD_UNSIGNED.test(rest.split(/[;&|\n'"]/)[0] ?? ""),
  );
  if (!signs) return null;
  return deny(
    "ssh のセッションではログインキーチェーンが使えず、xcodebuild の署名が errSecInternalComponent で落ちます。署名を伴う xcodebuild（archive・-exportArchive・署名を切らない build や test）は、その Mac の GUI セッションで qt-gui-run -- xcodebuild … の形で流してください (G-19)",
  );
}

// --- G-20: Console の画面と道具の直しは Conductor が書かず、Muse に渡す ---
// Conductor かどうかは register.ts の reg.active で見分ける (Worker の指示書を受けたセッションでは
// tool.call のガード自体が働かない)。ここでは対象の道具とパスだけを見る
const G20_TOOLS = ["Edit", "Write", "NotebookEdit"];
const G20_DIRS = ["apps/console/", "tools/"];

/** "." と ".." を字面で畳む。根より上へ出たら null */
function normalizePath(path: string): string | null {
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.join("/");
}

/** repo の根からの相対パス。repo の外・決められないときは null */
function repoRelativePath(path: string, sessionRoot: string | null | undefined): string | null {
  const written = path.replaceAll("\\", "/");
  const absolute = written.startsWith("/") || /^[A-Za-z]:\//.test(written);
  if (!absolute) {
    // 相対パスは repo の根からの相対として読む ("../" で外へ出るものは外)
    return written.startsWith("~/") || written === "~" ? null : normalizePath(written);
  }
  const normalized = normalizePath(written);
  if (normalized === null) return null;
  if (sessionRoot) {
    const root = normalizePath(sessionRoot.replaceAll("\\", "/"));
    if (root === null) return null;
    if (root === "") return normalized;
    if (normalized === root) return "";
    return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : null;
  }
  // root が分からないときは、対象のフォルダを含むパスを対象とみなす (決められないまま通さない)
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length; i++) {
    if (segments[i] === "apps" && segments[i + 1] === "console" && segments[i + 2]) {
      return `apps/console/${segments.slice(i + 2).join("/")}`;
    }
    if (segments[i] === "tools" && segments[i + 1]) {
      return `tools/${segments.slice(i + 1).join("/")}`;
    }
  }
  return null;
}

const G20_REASON =
  "Console の画面と道具の直しは Conductor が書かない。qt_exec_start（executor muse）で Muse に渡すこと (G-20)";

// Bash の書き込み先を見るための簡単な字句解析。引用符で囲まれた中身は1つの語として扱い、
// シェルの完全な構文解析はしない
type ShellToken = { kind: "word" | "op" | "redirect"; value: string };

const SHELL_OPERATORS = [
  ";;&",
  ";;",
  ";&",
  "&&",
  "||",
  "|&",
  "&>>",
  "&>",
  "<<<",
  "<<-",
  ">>",
  ">|",
  ">&",
  "<<",
  "<&",
  "<>",
  ";",
  "|",
  "&",
  ">",
  "<",
  "(",
  ")",
];
const SHELL_REDIRECTS = new Set([
  ">",
  ">>",
  ">|",
  ">&",
  "&>",
  "&>>",
  "<",
  "<<",
  "<<-",
  "<<<",
  "<&",
  "<>",
]);

function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  let pendingHeredoc: { stripTabs: boolean } | null = null;
  let i = 0;

  const pushWord = (value: string) => {
    tokens.push({ kind: "word", value });
    if (pendingHeredoc) {
      heredocs.push({ delimiter: value, stripTabs: pendingHeredoc.stripTabs });
      pendingHeredoc = null;
    }
  };
  // $(...) や ${...} は中身を分けず、1つの語の一部として取り込む
  const captureBalanced = (open: string, close: string): string => {
    const start = i;
    let depth = 0;
    while (i < command.length) {
      const c = command[i] ?? "";
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        i++;
        while (i < command.length && command[i] !== c)
          i += command[i] === "\\" && c === '"' ? 2 : 1;
        i++;
        continue;
      }
      if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      i++;
    }
    return command.slice(start, i);
  };

  while (i < command.length) {
    const c = command[i] ?? "";
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === "#") {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      tokens.push({ kind: "op", value: "\n" });
      i++;
      // ヒアドキュメントの本文はコマンドではないので、終端の行まで読み飛ばす
      for (const heredoc of heredocs) {
        while (i < command.length) {
          const end = command.indexOf("\n", i);
          const line = command.slice(i, end === -1 ? command.length : end);
          i = end === -1 ? command.length : end + 1;
          const stripped = (heredoc.stripTabs ? line.replace(/^\t+/, "") : line).replace(/\r$/, "");
          if (stripped === heredoc.delimiter) break;
        }
      }
      heredocs.length = 0;
      continue;
    }
    const rest = command.slice(i);
    const fdRedirect = /^\d+(>>|>\||>&|>|<<-|<<<|<<|<&|<>|<)/.exec(rest);
    const operator = fdRedirect?.[1] ?? SHELL_OPERATORS.find((op) => rest.startsWith(op));
    if (operator) {
      const isRedirect = SHELL_REDIRECTS.has(operator);
      tokens.push({ kind: isRedirect ? "redirect" : "op", value: operator });
      pendingHeredoc =
        operator === "<<" || operator === "<<-" ? { stripTabs: operator === "<<-" } : null;
      i += fdRedirect ? fdRedirect[0].length : operator.length;
      continue;
    }
    if ((c === "{" || c === "}") && /[\s;]/.test(command[i + 1] ?? "\n")) {
      tokens.push({ kind: "op", value: c });
      pendingHeredoc = null;
      i++;
      continue;
    }
    // 語。引用符・置換・バックスラッシュの逃がしを解いて1つの値にする
    let value = "";
    while (i < command.length) {
      const ch = command[i] ?? "";
      if (/[\s;|&<>()]/.test(ch)) break;
      if (ch === "'") {
        const end = command.indexOf("'", i + 1);
        value += command.slice(i + 1, end === -1 ? command.length : end);
        i = end === -1 ? command.length : end + 1;
        continue;
      }
      if (ch === '"' || (ch === "$" && command[i + 1] === '"')) {
        i += ch === "$" ? 2 : 1;
        while (i < command.length && command[i] !== '"') {
          const inner = command[i] ?? "";
          if (inner === "\\" && /[$`"\\\n]/.test(command[i + 1] ?? "")) {
            if (command[i + 1] !== "\n") value += command[i + 1] ?? "";
            i += 2;
          } else if (inner === "$" && command[i + 1] === "(") {
            value += captureBalanced("(", ")");
          } else if (inner === "$" && command[i + 1] === "{") {
            value += captureBalanced("{", "}");
          } else {
            value += inner;
            i++;
          }
        }
        i++;
        continue;
      }
      if (ch === "$" && command[i + 1] === "'") {
        i += 2;
        while (i < command.length && command[i] !== "'") {
          if (command[i] === "\\" && i + 1 < command.length) {
            const escaped = command[i + 1] ?? "";
            value += { n: "\n", t: "\t", r: "\r" }[escaped] ?? escaped;
            i += 2;
          } else {
            value += command[i] ?? "";
            i++;
          }
        }
        i++;
        continue;
      }
      if (ch === "$" && command[i + 1] === "(") {
        value += captureBalanced("(", ")");
        continue;
      }
      if (ch === "$" && command[i + 1] === "{") {
        value += captureBalanced("{", "}");
        continue;
      }
      if (ch === "`") {
        const start = i;
        i++;
        while (i < command.length && command[i] !== "`") i += command[i] === "\\" ? 2 : 1;
        i++;
        value += command.slice(start, i);
        continue;
      }
      if (ch === "\\") {
        if (command[i + 1] === "\n") i += 2;
        else if (i + 1 < command.length) {
          value += command[i + 1] ?? "";
          i += 2;
        } else i++;
        continue;
      }
      value += ch;
      i++;
    }
    pushWord(value);
  }
  return tokens;
}

interface ParsedArgs {
  operands: string[];
  values: Map<string, string[]>;
}

/** 値を取る旗の値を除いた引数 (対象のファイル) と、その旗の値 */
function parseArgs(args: string[], valueShort: string, valueLong: string[]): ParsedArgs {
  const operands: string[] = [];
  const values = new Map<string, string[]>();
  const record = (key: string, value: string) => {
    const list = values.get(key) ?? [];
    list.push(value);
    values.set(key, list);
  };
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (afterDashDash || arg === "" || arg === "-" || !arg.startsWith("-")) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (valueLong.includes(name)) {
        if (eq !== -1) record(name, arg.slice(eq + 1));
        else if (i + 1 < args.length) record(name, args[++i] ?? "");
      }
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j] ?? "";
      if (!valueShort.includes(flag)) continue;
      const rest = arg.slice(j + 1);
      if (rest) record(flag, rest.startsWith("=") ? rest.slice(1) : rest);
      else if (i + 1 < args.length) record(flag, args[++i] ?? "");
      break;
    }
  }
  return { operands, values };
}

/** sed -i・perl -i の対象のファイル。-i が無ければ null (読むだけ) */
function inPlaceTargets(name: string, args: string[]): string[] | null {
  let inPlace = false;
  let hasScript = false;
  const operands: string[] = [];
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (afterDashDash || arg === "" || arg === "-" || !arg.startsWith("-")) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      if (name === "sed") {
        const eq = arg.indexOf("=");
        const flag = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
        if (flag === "in-place") inPlace = true;
        else if (flag === "expression" || flag === "file") {
          hasScript = true;
          if (eq === -1) i++;
        } else if (flag === "line-length" && eq === -1) i++;
      }
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j] ?? "";
      if (flag === "i") {
        inPlace = true;
        break; // 残りは接尾辞 (-i.bak)
      }
      const scriptFlag =
        name === "sed" ? flag === "e" || flag === "f" : flag === "e" || flag === "E";
      const valueFlag = name === "sed" ? flag === "l" : "MmIxF".includes(flag);
      if (scriptFlag || valueFlag) {
        if (scriptFlag) hasScript = true;
        if (j === arg.length - 1) i++; // 値は次の引数
        break;
      }
      // perl の -0・-l・-d・-D・-V は残りがその旗の値
      if (name === "perl" && "0ldDV".includes(flag)) break;
    }
  }
  if (!inPlace) return null;
  // -e・-f が無ければ最初の引数がスクリプトで、残りが対象
  return hasScript ? operands : operands.slice(1);
}

/** Bash のコマンドが書く先のパス (cd をたどって、相対パスはそのフォルダからの相対として解く) */
function bashWriteTargets(command: string, sessionRoot: string | null | undefined): string[] {
  const targets: string[] = [];
  let cwd: Cwd = sessionRoot ?? null;
  const resolve = (target: string): string => {
    if (
      !target ||
      target.startsWith("/") ||
      target.startsWith("~") ||
      target.startsWith("$") ||
      cwd === null ||
      cwd === UNKNOWN_DIR
    ) {
      return target;
    }
    return joinDir(cwd, target);
  };

  let segment: ShellToken[] = [];
  const flush = () => {
    if (segment.length === 0) return;
    const words: string[] = [];
    for (let i = 0; i < segment.length; i++) {
      const token = segment[i];
      if (!token) continue;
      if (token.kind === "redirect") {
        const next = segment[i + 1];
        const target = next?.kind === "word" ? next.value : null;
        if (target !== null) i++;
        // > と >> の書き込み先。2>&1 のような数字の向け先と /dev/null は除く
        const writes =
          [">", ">>", ">|", "&>", "&>>"].includes(token.value) ||
          (token.value === ">&" && target !== null && !/^(\d+|-)$/.test(target));
        if (target && writes && target !== "/dev/null") targets.push(resolve(target));
        continue;
      }
      if (token.kind === "word") words.push(token.value);
    }
    // コマンドの位置 (環境変数の代入・sudo・then などを除く)
    let at = 0;
    while (at < words.length) {
      const word = words[at] ?? "";
      const base = word.split("/").pop() ?? "";
      if (["then", "do", "else", "elif", "if", "while", "until", "!", "time"].includes(word)) {
        at++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        at++;
        continue;
      }
      if (["sudo", "command", "builtin", "exec"].includes(base)) {
        at++;
        while (at < words.length && (words[at] ?? "").startsWith("-") && words[at] !== "-") {
          const flag = words[at] ?? "";
          at++;
          if (flag === "--") break;
          if (base === "sudo" && /^-[ugphCTt]$/.test(flag)) at++;
          else if (base === "exec" && flag === "-a") at++;
        }
        continue;
      }
      break;
    }
    const name = (words[at] ?? "").split("/").pop() ?? "";
    const args = words.slice(at + 1);
    if (name === "cd") {
      const dir = parseArgs(args, "", []).operands[0];
      if (dir === undefined || dir === "~" || dir.startsWith("~/")) cwd = dir ?? "~";
      else if (dir === "-" || /[$`*?[]/.test(dir)) cwd = UNKNOWN_DIR;
      else if (cwd === UNKNOWN_DIR) cwd = dir.startsWith("/") ? dir : UNKNOWN_DIR;
      else cwd = joinDir(cwd, dir);
    } else if (name === "tee") {
      for (const target of parseArgs(args, "", []).operands) {
        if (target !== "-") targets.push(resolve(target));
      }
    } else if (name === "sed" || name === "perl") {
      for (const target of inPlaceTargets(name, args) ?? []) targets.push(resolve(target));
    } else if (["cp", "mv", "rsync", "install"].includes(name)) {
      const parsed =
        name === "install"
          ? parseArgs(args, "mogtS", [
              "mode",
              "owner",
              "group",
              "target-directory",
              "suffix",
              "strip-program",
            ])
          : name === "rsync"
            ? parseArgs(args, "efTBM", [
                "rsh",
                "rsync-path",
                "exclude",
                "include",
                "filter",
                "exclude-from",
                "include-from",
                "files-from",
                "bwlimit",
                "timeout",
                "contimeout",
                "port",
                "log-file",
                "out-format",
                "password-file",
                "max-size",
                "min-size",
                "chmod",
                "chown",
                "copy-dest",
                "link-dest",
                "compare-dest",
                "backup-dir",
                "suffix",
                "temp-dir",
                "partial-dir",
                "block-size",
                "remote-option",
              ])
            : parseArgs(args, "tS", ["target-directory", "suffix"]);
      const targetDir = [
        ...(parsed.values.get("t") ?? []),
        ...(parsed.values.get("target-directory") ?? []),
      ];
      if (targetDir.length > 0 && name !== "rsync") {
        targets.push(resolve(targetDir[targetDir.length - 1] ?? ""));
      } else if (parsed.operands.length >= (name === "install" ? 1 : 2)) {
        // cp・mv・rsync・install の最後の引数が書き込み先
        targets.push(resolve(parsed.operands[parsed.operands.length - 1] ?? ""));
      }
    } else if (["rm", "touch", "truncate", "patch"].includes(name)) {
      const parsed =
        name === "touch"
          ? parseArgs(args, "drtA", ["date", "reference", "time"])
          : name === "truncate"
            ? parseArgs(args, "sr", ["size", "reference"])
            : name === "patch"
              ? parseArgs(args, "pidorBVYzFgxD", [
                  "strip",
                  "input",
                  "directory",
                  "output",
                  "reject-file",
                  "prefix",
                  "version-control",
                  "suffix",
                  "fuzz",
                  "get",
                  "debug",
                  "define",
                ])
              : parseArgs(args, "", []);
      for (const target of parsed.operands) targets.push(resolve(target));
      if (name === "patch") {
        for (const key of ["o", "output", "r", "reject-file"]) {
          for (const target of parsed.values.get(key) ?? []) targets.push(resolve(target));
        }
      }
    }
    segment = [];
  };

  for (const token of tokenizeShell(command)) {
    if (token.kind === "op") flush();
    else segment.push(token);
  }
  flush();
  return targets;
}

export function checkG20(call: ToolCallLike, ctx: GuardContext = {}): GuardDecision | null {
  if (G20_TOOLS.includes(call.tool)) {
    const path = inputString(call.input, "file_path") || inputString(call.input, "notebook_path");
    if (!path) return null;
    const relative = repoRelativePath(path, ctx.sessionRoot);
    if (relative === null || !G20_DIRS.some((dir) => relative.startsWith(dir))) return null;
    return deny(G20_REASON);
  }
  const command = bashCommand(call);
  if (!command) return null;
  for (const target of bashWriteTargets(command, ctx.sessionRoot)) {
    const relative = repoRelativePath(target, ctx.sessionRoot);
    if (relative === null) continue;
    // フォルダそのもの (rm -rf tools など) も対象にする
    if (
      relative === "apps/console" ||
      relative === "tools" ||
      G20_DIRS.some((dir) => relative.startsWith(dir))
    ) {
      return deny(G20_REASON);
    }
  }
  return null;
}

/** tool.call の入口: 同期ガードを順に適用する (G-11 は非同期のため別) */
export function checkToolCallSync(call: ToolCallLike, ctx: GuardContext): GuardDecision {
  const checks: (GuardDecision | null)[] = [
    checkG12(call),
    checkG08(call, ctx),
    checkG10(call),
    checkG06(call, ctx),
    checkG09(call, ctx),
    checkG15(call, ctx),
    checkG16(call),
    checkG17(call, ctx),
    checkG18(call),
    checkG19(call),
    checkG20(call, ctx),
  ];
  for (const decision of checks) {
    if (decision && decision.action !== "allow") return decision;
  }
  return ALLOW;
}
