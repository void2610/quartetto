import { SEARCH_FREE_CALLS } from "@quartetto/core/pure/guard-rules";
// Conductor が Worker に渡さず自分で探し続けるのを止めるガード。数は state に持ち、見回りには頼らない
import { state } from "./state.js";

/** Worker に渡すまでに通す探しの呼び出しの数 */
export { SEARCH_FREE_CALLS };

const EXEC_TOOL_RE = /(^|__)qt_exec_(start|assign|send)$/;
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const SEARCH_COMMANDS = new Set(["grep", "rg", "find", "sed", "cat", "head", "tail", "awk"]);
const GIT_SEARCH_SUBCOMMANDS = new Set(["diff", "show", "log", "grep"]);
// 検収として通す git の操作。fetch は元から探しに数えない
const GIT_ACCEPTANCE_SUBCOMMANDS = new Set(["diff", "show", "log"]);

/** active な lease の検収に結びつく参照。報告のコミットと QT-BRANCH */
export interface AcceptanceRefs {
  commits: readonly string[];
  branches: readonly string[];
}

const NO_ACCEPTANCE_REFS: AcceptanceRefs = { commits: [], branches: [] };

/**
 * lease の QT-BRANCH と報告から、検収として通す参照を取り出す純関数。
 * コミットは成果物のコミット URL からだけ取る (要約中の16進は別の物を指しうる)。
 * main のような基点のブランチ名は、リポジトリ全体の履歴読みと区別できないため除く
 */
export function acceptanceRefsFrom(
  briefBranch: unknown,
  report:
    | {
        branch?: string | null;
        artifacts?: readonly { ref?: string | null }[] | null;
      }
    | undefined,
): AcceptanceRefs {
  const branches = new Set<string>();
  for (const b of [briefBranch, report?.branch]) {
    if (typeof b === "string" && b && b !== "main" && b !== "master") branches.add(b);
  }
  const commits = new Set<string>();
  for (const a of report?.artifacts ?? []) {
    const m = typeof a?.ref === "string" ? a.ref.match(/\/commit\/([0-9a-f]{7,40})\b/i) : null;
    if (m?.[1]) commits.add(m[1].toLowerCase());
  }
  return { commits: [...commits], branches: [...branches] };
}
// 次の語を値として取る git の全体オプション
const GIT_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);

/** ターンの終わりと Worker へ渡したときに、探しの数を 0 に戻す */
export function resetSearchCount(): void {
  state.searchCalls = 0;
}

function cleanPath(raw: string): string {
  return raw.replace(/^["'`(]+/, "").replace(/["'`),:]+$/, "");
}

/** scratchpad と claude-artifacts の下だけを指すパスかどうか */
function isExemptPath(raw: string): boolean {
  const p = cleanPath(raw);
  // セッションの scratchpad は置き場所が環境で変わるため、区切りの中の名前で見る
  if (/(^|\/)scratchpad(\/|$)/.test(p)) return true;
  if (p === "/private/tmp/claude-501" || p.startsWith("/private/tmp/claude-501/")) return true;
  if (p === "/tmp/claude-501" || p.startsWith("/tmp/claude-501/")) return true;
  if (/^(~|\$HOME|\$\{HOME\})\/Documents\/claude-artifacts(\/|$)/.test(p)) return true;
  return /^\/(Users|home)\/[^/]+\/Documents\/claude-artifacts(\/|$)/.test(p);
}

function stringArg(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  return typeof v === "string" ? v : "";
}

/** Read・Grep・Glob のうち、画像と免除先だけの読み取りを除いたものが探しかどうか */
function isSearchToolCall(tool: string, input: Record<string, unknown>): boolean {
  if (tool === "Read") {
    const file = stringArg(input, "file_path");
    return !IMAGE_RE.test(cleanPath(file)) && !isExemptPath(file);
  }
  if (tool === "Grep") {
    const path = stringArg(input, "path");
    return !(path && isExemptPath(path));
  }
  if (tool === "Glob") {
    const path = stringArg(input, "path");
    if (path) return !isExemptPath(path);
    // pattern が免除先の絶対パスで始まるものだけ通す
    return !isExemptPath(stringArg(input, "pattern").split("*")[0] ?? "");
  }
  return false;
}

/** 引用符を外して語に分ける。引用符の中の空白は語を分けない */
function tokenize(segment: string): string[] {
  const out: string[] = [];
  for (const m of segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

interface Segment {
  /** 探しのコマンドかどうか */
  search: boolean;
  /** 免除先だけを指しているかどうか */
  exempt: boolean;
  /** cd の行き先 (免除先かどうかの判定に使う) */
  cdExempt: boolean | null;
}

/** git の引数 (範囲・コミット・ブランチ) が検収の参照に当たるかどうか */
function isAcceptanceGitArgs(args: readonly string[], refs: AcceptanceRefs): boolean {
  if (refs.commits.length === 0 && refs.branches.length === 0) return false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg.startsWith("-")) continue;
    for (const part of arg.split(/\.{2,3}/)) {
      const rev = part.replace(/[~^].*$/, "");
      if (refs.branches.some((b) => rev === b || rev.endsWith(`/${b}`))) return true;
      for (const hex of rev.matchAll(/[0-9a-f]{7,40}/gi)) {
        const h = hex[0].toLowerCase();
        if (refs.commits.some((c) => c.startsWith(h) || h.startsWith(c))) return true;
      }
    }
  }
  return false;
}

function parseSegment(raw: string, cdExemptBefore: boolean, refs: AcceptanceRefs): Segment {
  const tokens = tokenize(raw);
  let i = 0;
  // 環境変数の代入と command などの前置きは頭に数えない
  while (
    i < tokens.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i] ?? "") ||
      ["command", "builtin", "exec", "time", "sudo"].includes(tokens[i] ?? ""))
  ) {
    i++;
  }
  const head =
    cleanPath(tokens[i] ?? "")
      .split("/")
      .pop() ?? "";
  const args = tokens.slice(i + 1);
  if (head === "cd") {
    const dest = args.find((a) => !a.startsWith("-")) ?? "";
    return { search: false, exempt: false, cdExempt: dest ? isExemptPath(dest) : false };
  }
  let rest: string[] | null = null;
  let gitSub = "";
  const extraPaths: string[] = [];
  if (SEARCH_COMMANDS.has(head)) {
    rest = args;
  } else if (head === "git") {
    let j = 0;
    while (j < args.length) {
      const a = args[j] ?? "";
      if (GIT_VALUE_OPTIONS.has(a)) {
        if (a === "-C" && args[j + 1]) extraPaths.push(args[j + 1] as string);
        j += 2;
      } else if (a.startsWith("-")) {
        j++;
      } else {
        break;
      }
    }
    gitSub = args[j] ?? "";
    if (GIT_SEARCH_SUBCOMMANDS.has(gitSub)) rest = args.slice(j + 1);
  }
  if (rest === null) return { search: false, exempt: false, cdExempt: null };
  // 報告のコミットか QT-BRANCH を引数に取る log・show・diff は検収で、探しの数に足さない
  if (GIT_ACCEPTANCE_SUBCOMMANDS.has(gitSub) && isAcceptanceGitArgs(rest, refs)) {
    return { search: true, exempt: true, cdExempt: null };
  }
  // パスらしい引数を集める。grep・sed・awk の最初の非オプションは型や台本なので除く
  const candidates = [...extraPaths];
  let skippedPattern = false;
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k] ?? "";
    if (a === ">" || a === ">>" || a === "2>" || a === "&>") {
      k++;
      continue;
    }
    if (/^\d*>>?/.test(a) || a.startsWith("-")) continue;
    if (!skippedPattern && ["grep", "rg", "sed", "awk"].includes(head)) {
      skippedPattern = true;
      continue;
    }
    if (a.includes("/")) candidates.push(a);
  }
  const exempt =
    candidates.length > 0
      ? candidates.every((c) => isExemptPath(c) || (cdExemptBefore && !/^[/~$]/.test(c)))
      : cdExemptBefore;
  return { search: true, exempt, cdExempt: null };
}

/** &&・;・||・改行で分けた各コマンドのパイプの最初のコマンドだけを取り出す (引用の中では分けず、パイプの2つ目以降は出力の絞りとして取り出さない) */
function firstPipeStages(command: string): string[] {
  const stages: string[] = [];
  let current = "";
  // パイプの2つ目以降は集めない。区切りに当たったら次のコマンドから集め直す
  let collecting = true;
  let quote: "'" | '"' | null = null;
  // $'…' の中では \' が引用を閉じない
  let ansiQuote = false;
  const push = () => {
    stages.push(current);
    current = "";
    collecting = true;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (quote === "'") {
      if (collecting) current += c;
      if (ansiQuote && c === "\\" && next) {
        if (collecting) current += next;
        i++;
      } else if (c === "'") {
        quote = null;
        ansiQuote = false;
      }
      continue;
    }
    if (quote === '"') {
      if (collecting) current += c;
      if (c === "\\" && next) {
        if (collecting) current += next;
        i++;
      } else if (c === '"') {
        quote = null;
      }
      continue;
    }
    if (c === "\\" && next) {
      if (collecting) current += c + next;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      ansiQuote = c === "'" && current.endsWith("$");
      if (collecting) current += c;
      continue;
    }
    if ((c === "&" && next === "&") || (c === "|" && next === "|")) {
      push();
      i++;
      continue;
    }
    if (c === ";" || c === "\n") {
      push();
      continue;
    }
    if (c === "|") {
      collecting = false;
      continue;
    }
    if (collecting) current += c;
  }
  stages.push(current);
  return stages;
}

/**
 * Bash のうち、パイプの最初のコマンドが探しで、免除先だけを指していないものが探しかどうか。
 * 検収の参照 (refs) を渡す純関数で、状態には触らない
 */
export function isSearchBash(command: string, refs: AcceptanceRefs = NO_ACCEPTANCE_REFS): boolean {
  let cdExempt = false;
  let found = false;
  for (const raw of firstPipeStages(command)) {
    const seg = parseSegment(raw, cdExempt, refs);
    if (seg.cdExempt !== null) cdExempt = seg.cdExempt;
    if (seg.search && !seg.exempt) found = true;
  }
  return found;
}

/** active な lease ぶんの検収の参照を1つにまとめる */
function currentAcceptanceRefs(): AcceptanceRefs {
  const commits: string[] = [];
  const branches: string[] = [];
  for (const refs of Object.values(state.acceptanceRefs)) {
    commits.push(...refs.commits);
    branches.push(...refs.branches);
  }
  return { commits, branches };
}

/**
 * メインのループのツールの呼び出しごとに判定する。Worker へ渡す道具は数を戻して通す。
 * 探しは SEARCH_FREE_CALLS 回まで通し、それを超えたら止める
 */
export function checkSearchGuard(
  tool: string,
  input: Record<string, unknown>,
): { deny: string } | null {
  if (EXEC_TOOL_RE.test(tool)) {
    resetSearchCount();
    return null;
  }
  if (tool.startsWith("mcp__")) return null;
  const search =
    tool === "Bash"
      ? isSearchBash(stringArg(input, "command"), currentAcceptanceRefs())
      : isSearchToolCall(tool, input);
  if (!search) return null;
  state.searchCalls += 1;
  if (state.searchCalls <= SEARCH_FREE_CALLS) return null;
  return {
    deny: "調査は自動割り当てで Worker に任せる。人間の言葉を写した指示書で qt_exec_start（続きなら qt_exec_assign・qt_exec_send）を呼んでから続ける",
  };
}
