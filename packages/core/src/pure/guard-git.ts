import {
  ALLOW,
  type Cwd,
  type GuardContext,
  type GuardDecision,
  type ToolCallLike,
  UNKNOWN_DIR,
  bashCommand,
  commandWords,
  deny,
  deploymentArgs,
  inputString,
  joinDir,
  splitCommandSegments,
} from "./guard-context.js";
// --- G-06: direct のプロジェクトでは PR 作成を拒否 (R-35, FIX-26) ---
// 先頭の語だけを見ると cd x && gh pr create や gh api で抜けるため、G-08 と同じく節ごとに見る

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

export function isPrCreateCall(call: ToolCallLike) {
  return (
    call.tool === "mcp__github__create_pull_request" ||
    segmentsWithDir(bashCommand(call)).some(({ segment }) => isPrCreateSegment(segment))
  );
}

export function checkG06(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  const policies = ctx.projectPolicies;
  if (policies === null && isPrCreateCall(call))
    return deny("Hub からプロジェクトのブランチ方針を取得できません (G-06)");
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
    // 明示の対象が無いときは cd 先の remote、次に現在の作業場所の順に照合する。
    const repo =
      written ||
      (dir && ctx.repositories?.get(dir)) ||
      (isOutsideQuartetto(dir, ctx) ? "" : (ctx.operationRepository ?? ""));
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

/** マージをする呼び出しか (G-08 の対象) */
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

export function checkG08(call: ToolCallLike): GuardDecision | null {
  return isMergeCall(call) ? deny("PR のマージは GitHub 上で行ってください (G-08)") : null;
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

function unquote(word: string): string {
  return word.replace(/^(["'])(.*)\1$/, "$2");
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

/** push・デプロイ・PR の作成とマージの対象フォルダ (綴りのまま)。実行環境で remote を調べる */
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

function deployWords(segment: string) {
  const args = deploymentArgs(segment);
  if (
    args.includes("--dry-run") &&
    (args[0]?.startsWith("deploy") || (args[0] === "wrangler" && args[1] === "deploy"))
  )
    return "";
  return args.join(" ");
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
