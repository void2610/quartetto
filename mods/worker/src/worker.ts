// Worker mod の判定 (8節)。lease を受けたセッションでだけ働く (W-03)。
import { extractQtReportRaw, parseQtReport } from "@quartetto/core/pure/report";

/** W-01 / W-02: 一覧から取り除くツール */
export const WORKER_REMOVED_TOOLS = [
  "mcp__claude-code-remote__subscribe_pr_activity",
  "mcp__github__merge_pull_request",
  "mcp__github__enable_pr_auto_merge",
];

export function applyWorkerToolList(tools: string[]): string[] {
  return tools.filter((tool) => !WORKER_REMOVED_TOOLS.includes(tool));
}

export interface WorkerToolCall {
  tool: string;
  input: Record<string, unknown>;
}

export type WorkerDecision = { action: "allow" } | { action: "deny"; reason: string };

const ALLOW: WorkerDecision = { action: "allow" };

function commandWords(command: string): string[] {
  return command.trim().split(/\s+/).filter(Boolean);
}

/** シェルのコマンド列を節に分ける (&& || ; | 改行) */
function commandSegments(command: string): string[] {
  return command.split(/&&|\|\||;|\||\n/);
}

/** git の大域オプションのうち、次の単語を値に取るもの (git -C dir push など) */
const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);

/** 節の単語列から git push の位置を探し、push 以降の単語列を返す。push でなければ null */
function gitPushWords(words: string[]): string[] | null {
  const gitIndex = words.indexOf("git");
  if (gitIndex === -1) return null;
  let i = gitIndex + 1;
  while (i < words.length && (words[i] as string).startsWith("-")) {
    i += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(words[i] as string) ? 2 : 1;
  }
  return words[i] === "push" ? words.slice(i) : null;
}

/** コマンド列の中のすべての git push の節の単語列 (push から後ろ)。push が無ければ空 */
export function pushSegmentsWords(command: string): string[][] {
  const out: string[][] = [];
  for (const segment of commandSegments(command)) {
    const words = gitPushWords(commandWords(segment));
    if (words) out.push(words);
  }
  return out;
}

/** git push のオプションのうち、次の単語を値に取るもの */
const PUSH_OPTIONS_WITH_VALUE = new Set([
  "-o",
  "--push-option",
  "--repo",
  "--receive-pack",
  "--exec",
]);

/** refspec の行き先のブランチ名。src:dst の dst、src だけなら src。HEAD は null (現在のブランチ) */
function refspecDestination(refspec: string): string | null {
  const spec = refspec.replace(/^\+/, "");
  const dst = spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : spec;
  if (dst === "" || dst === "HEAD") return null;
  return dst.replace(/^refs\/heads\//, "");
}

/**
 * git push の行き先のブランチ名をすべて取り出す (W-05)。push が無ければ undefined。
 * refspec が無い・HEAD の行き先は null (現在のブランチで判定する)。--all / --mirror は "--all" / "--mirror" として返す
 */
export function pushTargetBranches(command: string): (string | null)[] | undefined {
  const segments = pushSegmentsWords(command);
  if (segments.length === 0) return undefined;
  const targets: (string | null)[] = [];
  for (const words of segments) {
    const positional: string[] = [];
    let wholesale: string | null = null;
    for (let i = 1; i < words.length; i++) {
      const w = words[i] as string;
      if (w === "--all" || w === "--mirror" || w === "--branches") wholesale = w;
      // 2>&1 や > log はシェルのリダイレクトで、push の行き先ではない
      const redirect = /^(\d*|&)(>>?|<)(&?\d+|.*)?$/.exec(w);
      if (redirect) {
        if (!redirect[3]) i++;
        continue;
      }
      if (PUSH_OPTIONS_WITH_VALUE.has(w)) i++;
      else if (!w.startsWith("-")) positional.push(w);
    }
    const refspecs = positional.slice(1);
    if (wholesale) targets.push(wholesale);
    else if (refspecs.length === 0) targets.push(null);
    else for (const r of refspecs) targets.push(refspecDestination(r));
  }
  return targets;
}

/** 人間が Worker のセッションでじかに main への push を言いつけてから、main への push を通す長さ */
export const MAIN_PUSH_GRANT_MS = 60 * 60_000;

const MAIN_PUSH_INSTRUCTION =
  /main\s*に\s*(push|プッシュ)\s*(しろ|して|しといて|せよ|お願い|頼む)/i;
const MAIN_PUSH_REFUSAL = /main\s*に\s*(push|プッシュ)\s*(しない|するな|しては|しちゃ|しなくて)/i;

export interface HumanUtteranceLike {
  text: string;
  /** 発言の時刻 (ms) */
  at: number;
}

/** 人間の発言のうち、いちばん新しい main への push の言いつけから MAIN_PUSH_GRANT_MS までの時刻。無ければ null */
export function mainPushGrantedUntil(utterances: readonly HumanUtteranceLike[]): number | null {
  let latest: number | null = null;
  for (const u of utterances) {
    if (!MAIN_PUSH_INSTRUCTION.test(u.text) || MAIN_PUSH_REFUSAL.test(u.text)) continue;
    if (Number.isFinite(u.at) && (latest === null || u.at > latest)) latest = u.at;
  }
  return latest === null ? null : latest + MAIN_PUSH_GRANT_MS;
}

/** コマンドの中に git pull --rebase があるか (W-05 の前提の判定) */
export function isPullRebaseCommand(command: string): boolean {
  return commandSegments(command).some((segment) => {
    const words = commandWords(segment);
    const gitIndex = words.indexOf("git");
    return gitIndex !== -1 && words[gitIndex + 1] === "pull" && words.includes("--rebase");
  });
}

/** git push が強制 push か (W-05)。--force / -f / +refspec を見る */
export function isForcePush(command: string): boolean {
  return pushSegmentsWords(command).some((words) =>
    words
      .slice(1)
      .some(
        (w) =>
          w === "--force" ||
          w === "--force-with-lease" ||
          w === "-f" ||
          w.startsWith("--force-") ||
          w.startsWith("+"),
      ),
  );
}

export interface WorkerCheckState {
  leaseId: string | null;
  taskId: string | null;
  branch?: string | null;
  /** QT-PR (FIX-26, W-03) */
  pr?: "open" | "none" | null;
  /** git pull --rebase をこのセッションで実行したか (W-05)。判定の中で更新される */
  pulledRebase?: boolean;
  /** このセッションの人間の発言 (W-05 の main への push の言いつけを読む) */
  humanUtterances?: readonly HumanUtteranceLike[];
}

export function checkWorkerToolCall(
  call: WorkerToolCall,
  state: WorkerCheckState,
  currentBranch?: string | null,
  now: number = Date.now(),
): WorkerDecision {
  // W-03: QT-LEASE の無いセッションではすべて無効
  if (!state.leaseId) return ALLOW;
  // W-08 (FIX-26): QT-PR: none のときは PR を作らない
  if (state.pr === "none") {
    if (call.tool === "mcp__github__create_pull_request") {
      return { action: "deny", reason: "QT-PR: none のため PR は作りません (W-08, R-35)" };
    }
    if (call.tool === "Bash") {
      const w = commandWords(String(call.input.command ?? ""));
      if (w[0] === "gh" && w[1] === "pr" && w[2] === "create") {
        return { action: "deny", reason: "QT-PR: none のため PR は作りません (W-08, R-35)" };
      }
    }
  }
  if (call.tool !== "Bash") return ALLOW;
  const command = String(call.input.command ?? "");
  const words = commandWords(command);
  // W-02: gh pr merge は拒否
  if (words[0] === "gh" && words[1] === "pr" && words[2] === "merge") {
    return { action: "deny", reason: "PR のマージは Conductor と人間が行います (W-02)" };
  }
  // W-05 の前提: pull --rebase の実行を控える
  if (isPullRebaseCommand(command)) state.pulledRebase = true;
  // W-05 (FIX-22, FIX-26): push の行き先は QT-BRANCH で指定されたブランチだけ。強制 push は拒否
  const targets = pushTargetBranches(command);
  if (targets !== undefined) {
    if (isForcePush(command)) {
      return { action: "deny", reason: "強制 push はできません (W-05)" };
    }
    if (state.branch) {
      const grantUntil = mainPushGrantedUntil(state.humanUtterances ?? []);
      const mainGranted = grantUntil !== null && now < grantUntil;
      for (const target of targets) {
        const branch = target ?? currentBranch ?? null;
        if (!branch || branch === state.branch) continue;
        // 人間がこのセッションでじかに main への push を言いつけてから1時間は、main への push を通す
        if (branch === "main" && mainGranted) continue;
        return {
          action: "deny",
          reason: `push 先は QT-BRANCH (${state.branch}) だけです (W-05)。対象: ${branch}`,
        };
      }
    }
    // W-05: QT-PR: none では、push の前に git pull --rebase を求める
    if (state.pr === "none" && !state.pulledRebase) {
      return {
        action: "deny",
        reason: "QT-PR: none では push の前に git pull --rebase してください (W-05)",
      };
    }
  }
  return ALLOW;
}

/** W-04: 最後の応答に qt-report があり、スキーマに合うか */
export function checkStopReport(
  text: string,
  state: { leaseId: string | null },
): { ok: true } | { ok: false; reason: string } {
  if (!state.leaseId) return { ok: true };
  const raw = extractQtReportRaw(text);
  if (raw === null) {
    return {
      ok: false,
      reason:
        "最後の応答に qt-report ブロックがありません。作業を終える前に、指示書の「報告」の形式で qt-report を書いてください (W-04)",
    };
  }
  const report = parseQtReport(text);
  if (!report) {
    return {
      ok: false,
      reason:
        "qt-report の形式が @quartetto/core のスキーマに合いません。lease_id / task_id / status / summary を確かめて書き直してください (W-04)",
    };
  }
  if (report.lease_id !== state.leaseId) {
    return {
      ok: false,
      reason: `qt-report の lease_id がこのセッションの lease (${state.leaseId}) と一致しません (W-04)`,
    };
  }
  return { ok: true };
}
