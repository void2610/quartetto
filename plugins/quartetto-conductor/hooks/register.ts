// Quartetto Conductor mod の入口 (F-30)。各機能を登録する。
// $ の呼び出しはこのファイルに閉じ、機能ファイルへは caps.ts の関数だけを渡す (MR-08)。
// 状態は state.ts のモジュール値として持つ (実物の $ に state という名詞はない)。
import { requireBranchPolicy } from "./lib/pure/executor.js";
import type { AutoPermissionApproval } from "./lib/pure/permission-approval.js";
import { CLAUDE_USAGE_POOL_ID, usageWindowText } from "./lib/pure/usage.js";
import type { EngineInterface, Register, RenderElement } from "claude-code";
import { ACCEPT_TOOLS, isAcceptToolName, recordViewedRead, runAcceptTool } from "./lib/acceptance.js";
import {
  checkPublishedArtifactsRegistered,
  isArtifactPublishCall,
  notePublishedArtifacts,
  takePublishedArtifacts,
} from "./lib/artifact-register.js";
import { deployTargetsOf, recordDeployed } from "./lib/brief.js";
import type { Caps } from "./lib/caps.js";
import { maybeCompact, onSessionCompacted, recordStepUsage } from "./lib/compact.js";
import { deliverPendingConsoleMessages, withToolContext } from "./lib/console-deliver.js";
import { forgetViewedImagesForConsole, noteViewedImageForConsole } from "./lib/console-images.js";
import {
  checkUnansweredConsole,
  clearUnanswered,
  isConsoleReplyTool,
} from "./lib/console-reply-guard.js";
import {
  CONSOLE_CONTEXT_SECTION_NAME,
  recordChatMessage,
  recordTurnComplete,
  recordTurnStart,
  recordTurnStepReply,
  refreshConsoleContextCache,
  takeFirstTurnConsoleContext,
  updateConductorState,
} from "./lib/console-sync.js";
import { startConsoleWaitLoop } from "./lib/console-wait.js";
import { CONTEXT_SECTION_NAME, contextSectionText, refreshContextCache } from "./lib/context.js";
import { smokeAfterDeploy } from "./lib/deploy-smoke.js";
import {
  EXEC_TOOLS,
  execApproveAutoForLease,
  execNudgeForLease,
  execSendForLease,
  execStatusForLease,
  isExecToolName,
  runExecTool,
} from "./lib/exec-tools.js";
import { checkForbiddenHumanWords } from "./lib/forbidden-words.js";
import {
  type GuardContext,
  applyG01,
  checkG11,
  checkToolCallSync,
  isMergeCall,
  pushDeployDirs,
} from "./lib/guards.js";
import { type SelfHost, detectSelfHost } from "./lib/host-shell.js";
import { createCurlHubFetch, hubGet, hubPost } from "./lib/hub-client.js";
import { readHubToken, resolveHubTokenFile } from "./lib/hub-token.js";
import { DEFAULT_HUB_URL, resolveHubUrl } from "./lib/hub-url.js";
import { checkIdleStop, resetIdleStopBounce } from "./lib/idle-stop.js";
import { fetchMergeGrant, fetchUsageGrant } from "./lib/merge-grant.js";
import { closeLeftoverRelayStreams } from "./lib/relay-cleanup.js";
import { checkSearchGuard, resetSearchCount } from "./lib/search-guard.js";
import { isQuartettoRemote, isWorkerBrief } from "./lib/session-gate.js";
import { maybeSetupSsh } from "./lib/ssh-setup.js";
import { state } from "./lib/state.js";
import { checkTextAsk } from "./lib/text-ask.js";
import { missingTools, ownToolNames } from "./lib/tool-presence.js";
import { toToolResultText } from "./lib/tool-result.js";
import { hubToolSpecs, isHubToolName, runHubTool } from "./lib/tools.js";
import { paneLines, refreshSummaryUi } from "./lib/ui.js";
import { currentUsage, ensureClaudeExecutorIds } from "./lib/usage.js";
import { isHumanUtterance, recordUtteranceAsync } from "./lib/utterances.js";
import { runCiVerify } from "./lib/verify-ci.js";
import {
  VIDEO_TOOLS,
  isVideoToolName,
  recordVideoSheetRead,
  runVideoFramesTool,
  videoGuardRefusal,
} from "./lib/video-frames.js";
import { armFlush, confirmByReply, flushWake, restoreWakeQueue } from "./lib/wake-queue.js";
import { type ActiveLease, startWakeLoop, wakeOnSessionStart } from "./lib/wake.js";

const PLUGIN_NAME = "quartetto-conductor";
const OWN_TOOL_RE = /^mcp__quartetto-conductor__qt_/;

/** $ から機能ファイル用の能力の束を組み立てる。このファイルの最上位関数だけが $ を受け取る */
function makeCaps($: EngineInterface): Caps {
  return {
    // Hub への通信は curl の子プロセスで運ぶ (CM-02, FIX-13)
    fetch: createCurlHubFetch(
      (argv, init) => $.process.run(argv, init),
      () => readHubToken(reg.hubTokenFile, (path) => $.fs.read(path) as Promise<string>),
    ),
    hubToken: () => readHubToken(reg.hubTokenFile, (path) => $.fs.read(path) as Promise<string>),
    processRun: (argv, init) => $.process.run(argv, init),
    // FIX-32 (5): 環境変数と hostname はプロセスの間変わらないため、1回だけ調べる
    selfHost: () => {
      reg.selfHost ??= detectSelfHost((argv, init) => $.process.run(argv, init));
      return reg.selfHost;
    },
    // $.tool.call の生成型は既知ツールの union で、MCP ツール名は実行時に決まるためここだけ型を外す
    toolCall: (input) =>
      $.tool.call(input as never) as Promise<{ result?: unknown; deny?: string }>,
    modelComplete: async (request) => {
      const r = await $.model.complete(request);
      return r.isAnswered ? r.text : "";
    },
    utteranceModel: () => reg.sessionModel,
    vcsDetect: (input) => $.vcs.detect(input),
    fsWrite: (path, text) => $.fs.write(path, text),
    fsRead: (path) => $.fs.read(path) as Promise<string>,
    fsExists: (path) => $.fs.exists(path),
    promptSubmit: (text) => $.prompt.submit({ text }),
    promptSubmitAsUser: (text) => $.prompt.submit({ text, asUser: true }),
    sessionId: async () => $.session.id(),
    sessionRoot: () => reg.sessionRoot,
    sessionRateLimits: async () => (await $.session.usage()).rateLimits,
    sessionContextTokens: async () => (await $.session.usage()).context.tokens ?? null,
    sessionCompact: async (instructions) => {
      const r = await $.session.compact({ instructions });
      if (r.skip !== undefined) return { skip: r.skip, texts: [] };
      return { tokensAfter: r.tokensAfter, texts: r.messages.map((m) => m.text ?? "") };
    },
    commandRun: (command, args) => $.command.run({ command, args }),
    recentMessages: async (last) => {
      const rows = await $.session.messages({ last });
      if ("deny" in rows) return [];
      // ツールの結果に添えた発言 (FIX-57 の手段 b) も見つけられるよう、結果の文も含める
      return rows.map((r) => {
        const results = (r as { toolResults?: { text?: string }[] }).toolResults ?? [];
        return {
          role: r.role,
          text: [r.text ?? "", ...results.map((t) => t.text ?? "")].join("\n"),
        };
      });
    },
    uiLog: (text, options) => $.ui.log(text, options),
    uiStatus: (text) => $.ui.status(text),
    uiToast: (text, options) => $.ui.toast(text, options),
    clockEvery: (ms, fn) => $.clock.every(ms, fn),
    clockSleep: (ms, options) => $.clock.sleep(ms, options),
  };
}

/** tool.call の入力から、ツール名などの予約フィールドを除いた引数を取り出す */
function toolArgs(e: Record<string, unknown>): Record<string, unknown> {
  const reserved = new Set([
    "tool",
    "tool_use_id",
    "consent",
    "agentId",
    "parentAgentId",
    "session_id",
    "prompt_id",
  ]);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(e)) {
    if (!reserved.has(key)) out[key] = value;
  }
  return out;
}

/** register の外側に置く共有状態。$ を渡せるのはファイル最上位の関数だけ (検証器の規則) */
const reg = {
  hubUrl: "",
  /** FIX-32: QT_HUB_TOKEN_FILE のパス。null ならプロキシの注入に任せる */
  hubTokenFile: null as string | null,
  selfHost: null as Promise<SelfHost> | null,
  toolsRegistered: false,
  restoringTools: false,
  wakeStarted: false,
  sessionModel: "haiku",
  /** CM-04: sample-team/quartetto のセッションかどうか。session.start で判定する */
  active: false,
  /** セッションの作業コピーの root (G-04 の比較用)。session.start で記録する */
  sessionRoot: null as string | null,
  /** FIX-65: このモジュールで有効化を始めたか (入れ直された mod は session.start を受けない) */
  activationStarted: false,
  /** G-11: sha ごとに CI verify の一時ブランチを push した時刻 */
  verifyStarted: new Map<string, number>(),
};

/**
 * セッションで mod を有効にする (CM-04)。session.start と、会話の途中で mod が入れ直されたとき (FIX-65) に呼ぶ。
 * 入れ直された mod には session.start が来ないので、最初の発言・ツールの呼び出し・ターンの始まりで呼ぶ
 */
async function activateSession($: EngineInterface, cwd: string): Promise<void> {
  reg.activationStarted = true;
  // CM-04: quartetto のセッションでだけ有効にする。それ以外では何もしない
  reg.active = await detectQuartettoSession($, cwd);
  if (!reg.active) return;
  const caps = makeCaps($);
  // FIX-25: QT_HUB_URL があれば既定値を上書きする
  try {
    const envRun = await caps.processRun(["printenv", "QT_HUB_URL"]);
    if (envRun.exitCode === 0) reg.hubUrl = resolveHubUrl(envRun.stdout);
  } catch {
    // 読めなければ既定値のまま
  }
  // FIX-32: ローカルの Conductor は QT_HUB_TOKEN_FILE のトークンを付ける
  reg.hubTokenFile = null;
  try {
    const envRun = await caps.processRun(["printenv", "QT_HUB_TOKEN_FILE"]);
    if (envRun.exitCode === 0) reg.hubTokenFile = resolveHubTokenFile(envRun.stdout);
  } catch {
    // 読めなければプロキシの注入に任せる
  }
  const hubUrl = reg.hubUrl;
  await registerTools($);
  if (hubUrl) {
    // CN-15 / CN-17: セッションの ID を控え、様子と会話の控えを更新する
    state.sessionId = caps.sessionId ? await caps.sessionId().catch(() => null) : null;
    state.consoleContextInjected = false;
    state.consoleContextCache = null;
    void refreshConsoleContextCache(caps.fetch, hubUrl);
    void updateConductorState(caps.fetch, hubUrl, { state: "idle" }).catch(() => undefined);
    // CX-02: 文脈を取得してキャッシュする (非同期)
    void refreshContextCache(caps.fetch, hubUrl);
    void refreshSummaryUi(caps.fetch, hubUrl, caps.uiStatus);
    void $.session
      .model()
      .then((m) => {
        if (m) reg.sessionModel = m;
      })
      .catch(() => undefined);
    // UI-01: ペイン「Quartetto」を開く
    void $.ui.open({ id: "quartetto", title: "Quartetto" }).catch(() => undefined);
    // FIX-26 (G-06): プロジェクトの branch_policy を引いて控える
    void refreshProjectPolicies(caps, hubUrl).catch(() => undefined);
    // 前の mod が送り切れなかった出来事の控えと、二度起こさない鍵を読み戻す
    await restoreWakeQueue(caps).catch(() => 0);
    // WK-01: 起床ループを始める
    ensureWake($);
    // RL-07: SSH の準備 (一時鍵・証明書・~/.ssh/quartetto/config)
    void maybeSetupSsh(caps, hubUrl).catch(() => undefined);
    // FIX-30 (4): 前のセッションで閉じ損ねた中継ストリームを片付ける
    void closeLeftoverRelayStreams(caps, hubUrl)
      .then((n) => {
        if (n > 0) return caps.uiLog(`quartetto: 閉じ損ねた中継ストリームを ${n} 件閉じました`);
      })
      .catch(() => undefined);
  }
}

/** FIX-65: 会話の途中で入れ直された mod は session.start を受けないので、最初のフックで有効にする */
async function ensureActivated($: EngineInterface): Promise<void> {
  if (reg.activationStarted) return;
  const cwd = await $.session.cwd().catch(() => "");
  if (cwd) await activateSession($, cwd);
}

/**
 * CM-04 の判定。$.vcs.detect で作業コピーを取り、remote が sample-team/quartetto のときだけ有効にする。
 * 型定義は /plugin-types で作り直した 2.1.331 のものを使う (FIX-12)。
 */
async function detectQuartettoSession($: EngineInterface, cwd: string): Promise<boolean> {
  try {
    const copy = await $.vcs.detect({ path: cwd });
    reg.sessionRoot = copy?.root ?? null;
    return copy !== null && isQuartettoRemote(copy.remote ?? "");
  } catch {
    return false;
  }
}

/** G-09・G-11: コマンドの push・デプロイ先のうち、remote が sample-team/quartetto でないと分かったフォルダ */
async function nonQuartettoDirsOf(
  $: EngineInterface,
  call: { tool: string; input: Record<string, unknown> },
): Promise<Set<string>> {
  const out = new Set<string>();
  const command = call.tool === "Bash" ? call.input.command : "";
  if (typeof command !== "string" || !command) return out;
  const dirs = pushDeployDirs(command);
  if (dirs.length === 0) return out;
  let home = "";
  if (dirs.some((d) => d.startsWith("~"))) {
    try {
      home = (await makeCaps($).processRun(["printenv", "HOME"])).stdout.trim();
    } catch {
      // HOME が分からなければ ~ のフォルダは決められないものとして効かせる
    }
  }
  for (const dir of dirs) {
    let abs = dir;
    if (dir === "~" || dir.startsWith("~/")) abs = home ? home + dir.slice(1) : "";
    else if (!dir.startsWith("/")) abs = reg.sessionRoot ? `${reg.sessionRoot}/${dir}` : "";
    if (!abs.startsWith("/")) continue;
    try {
      const copy = await $.vcs.detect({ path: abs });
      if (copy && !isQuartettoRemote(copy.remote ?? "")) out.add(dir);
    } catch {
      // 決められないときは効かせる
    }
  }
  return out;
}

/** FIX-26 (G-06): Hub の projects から branch_policy を引いて state に控える */
async function refreshProjectPolicies(caps: Caps, hubUrl: string): Promise<void> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/projects", { limit: "500" })) as {
    items?: { id: string; repo?: unknown; config?: unknown }[];
  };
  const policies: Record<string, "pr" | "direct"> = {};
  for (const p of out.items ?? []) {
    const repo = typeof p.repo === "string" ? p.repo : "";
    // branch_policy は登録で必須。無いプロジェクトは補わずに誤りにする
    if (repo) policies[repo] = requireBranchPolicy(p.config, p.id).mode;
  }
  state.projectPolicies = policies;
}

const OWN_TOOL_SPECS = [...hubToolSpecs(), ...EXEC_TOOLS, ...ACCEPT_TOOLS, ...VIDEO_TOOLS];
const OWN_TOOL_NAMES = ownToolNames(
  PLUGIN_NAME,
  OWN_TOOL_SPECS.map((spec) => spec.name),
);

async function registerEachTool($: EngineInterface): Promise<void> {
  for (const spec of OWN_TOOL_SPECS) {
    await $.tool.register({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema as unknown as Record<string, unknown>,
    });
  }
}

async function registerTools($: EngineInterface): Promise<void> {
  if (reg.toolsRegistered) return;
  reg.toolsRegistered = true;
  await registerEachTool($);
}

/** FIX-33: 本体に外された qt_* を登録し直す。同じ名前の登録は置き換えなので、全部を登録してよい */
function restoreToolsIfMissing($: EngineInterface, listedNames: string[]): void {
  if (!reg.toolsRegistered || reg.restoringTools) return;
  const missing = missingTools(listedNames, OWN_TOOL_NAMES);
  if (missing.length === 0) return;
  reg.restoringTools = true;
  void registerEachTool($)
    .then(() =>
      $.ui.log(`quartetto: 一覧から外れた qt_* の ${missing.length} 件を登録し直しました (FIX-33)`),
    )
    // 次の tool.list か prompt.submit でやり直す
    .catch(() => undefined)
    .finally(() => {
      reg.restoringTools = false;
    });
}

function ensureWake($: EngineInterface): void {
  if (reg.wakeStarted || !reg.hubUrl) return;
  reg.wakeStarted = true;
  const caps = makeCaps($);
  // WK-09: 前のセッションから続く lease や agenda があれば、開始時に1回だけ起こす
  // WK-03: アダプターの status を起床ループへ差し込む
  const deps = {
    getExecStatus: (lease: ActiveLease) => execStatusForLease(caps, reg.hubUrl, lease),
    sendExec: (lease: ActiveLease, text: string) => execSendForLease(caps, reg.hubUrl, lease, text),
    nudgeExec: (lease: ActiveLease, text: string) =>
      execNudgeForLease(caps, reg.hubUrl, lease, text),
    approveAutoExec: (lease: ActiveLease, approval: AutoPermissionApproval) =>
      execApproveAutoForLease(caps, reg.hubUrl, lease, approval),
  };
  void wakeOnSessionStart(caps, reg.hubUrl, deps).catch(() => undefined);
  startWakeLoop(caps, reg.hubUrl, deps);
  // CN-12: Console の発言の待ち受けを session.start から途切れなく続ける
  startConsoleWaitLoop(caps, reg.hubUrl);
}

export const register: Register = (on, _options) => {
  // FIX-25 / CM-02: Hub の URL は既定値を持ち、userConfig は使わない。
  // 環境変数 QT_HUB_URL の上書きは session.start で読む
  reg.hubUrl = DEFAULT_HUB_URL;

  // セッション開始時: Hub ツールを登録する (7.4)
  on("session.start", async ($, e, next) => {
    await activateSession($, e.cwd);
    return next(e);
  });

  // UI-01: ペインの描画
  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (!reg.active || (e as { requestId?: string }).requestId !== "quartetto") {
      return (await next(e)) as RenderElement;
    }
    const ui = $.ui.resolve(e);
    const rest = await next(e);
    const lines = paneLines().map((line) => h(ui.Text, null, line));
    return h(ui.Box, { flexDirection: "column" }, rest, ...lines) as RenderElement;
  });

  // CX-01: prompt.context に quartetto-context のブロックを足す (実物に prompt.compose はない)
  // CN-17: セッションの最初のターンには Console の会話の直近20件と前のセッションも差し込む
  on("prompt.context", (_$, e, next) => {
    if (!reg.active) return next(e);
    const blocks = [...e.blocks, { name: CONTEXT_SECTION_NAME, text: contextSectionText() }];
    const consoleText = takeFirstTurnConsoleContext();
    if (consoleText) {
      blocks.push({ name: CONSOLE_CONTEXT_SECTION_NAME, text: consoleText });
    }
    return next({ ...e, blocks });
  });

  // UT-01: 人間の発言を原文のまま記録する。送信は妨げない ([qt-wake] は人間の発言に数えない)
  on("prompt.submit", async ($, e, next) => {
    await ensureActivated($);
    if (!reg.active) return next(e);
    if (e.text && isWorkerBrief(e.text)) {
      reg.active = false;
      return next(e);
    }
    ensureWake($);
    // FIX-33: tool.list が呼ばれないまま外れていた場合に備え、ターンの初めにも確かめる
    void $.tool
      .list()
      .then((tools) =>
        restoreToolsIfMissing(
          $,
          tools.map((t) => t.name),
        ),
      )
      .catch(() => undefined);
    if (e.text && isHumanUtterance(e.origin.kind, e.text)) {
      // 人間の新しい発言が来たら、止まりの差し戻しを再び出せるようにする (idle-stop.ts)
      resetIdleStopBounce();
      if (reg.hubUrl) {
        const caps = makeCaps($);
        recordUtteranceAsync(caps.fetch, caps.modelComplete, reg.sessionModel, reg.hubUrl, {
          session_id: "unknown",
          text: e.text,
        });
        // CN-16: chat からの発言も Console の会話に source: "chat" で足す ([qt-wake] は含めない)
        void recordChatMessage(caps.fetch, reg.hubUrl, e.text).catch(() => undefined);
      }
    }
    return next(e);
  });

  // CN-15: turn.start で様子を作業中にする (メインのループだけ)
  on("turn.start", ($, e, next) => {
    // ターンが始まったなら、人間がアプリで止めた状態は解けている
    if (!e.agentId) state.wakeQueue.stopped = false;
    if (!e.agentId) {
      state.conductorWorking = true;
      state.turnStartedAt = new Date().toISOString();
    }
    if (reg.active && reg.hubUrl && !e.agentId) {
      const caps = makeCaps($);
      void recordTurnStart(caps.fetch, reg.hubUrl, { agentId: e.agentId }).catch(() => undefined);
    }
    return next(e);
  });

  // CN-13: turn.complete で返事を記録し、様子を待機中にする (メインのループだけ)
  on("turn.complete", ($, e, next) => {
    // ターンの終わりの文は返事として記録されるので、次のターンへ未返事を持ち越さない
    if (!e.agentId) clearUnanswered();
    if (!e.agentId) resetSearchCount();
    // Hub への記録を待つ間に送り出しが「ターンの途中」と見誤らないよう、先に待機中にする
    if (!e.agentId) {
      state.conductorWorking = false;
      state.turnCompletedAt = new Date().toISOString();
    }
    const published = e.agentId ? [] : takePublishedArtifacts();
    if (reg.active && reg.hubUrl) {
      const caps = makeCaps($);
      const hubUrl = reg.hubUrl;
      void recordTurnComplete(
        caps.fetch,
        hubUrl,
        {
          answer: e.answer,
          turnId: e.turnId,
          agentId: e.agentId,
        },
        caps.processRun,
      )
        .catch(() => undefined)
        // ターンの文に人間に出す文の禁じ語 (判断を文で求める言い回しを含む) があれば、1回だけ差し戻す。
        // 差し戻したターンは、同じ文を text-ask でも起こさない (2回目は禁じ語を通すので、そちらで拾う)
        .then(() => {
          if (e.agentId) return undefined;
          if (checkForbiddenHumanWords(e.answer, e.turnId) === "bounced") return undefined;
          // 判断を文で求めてカードが無ければ、次の起こしで直させる
          return checkTextAsk(caps, hubUrl, e.answer, e.turnId).catch(() => false);
        })
        // publish した Artifact をタスクの成果物に登録しないまま終えたら、次の起こしで直させる
        .then(() => checkPublishedArtifactsRegistered(caps, hubUrl, published).catch(() => []))
        // 動いている Worker も「あなた待ち」も無いまま終えたら、1回だけ差し戻す
        .then(() =>
          e.agentId ? undefined : checkIdleStop(caps, hubUrl, e.turnId).catch(() => "skipped"),
        )
        // 文脈が大きければ、次の起こしより先にターンの切れ目で縮める
        .then(() => (e.agentId ? undefined : maybeCompact(caps, hubUrl)))
        .catch(() => undefined)
        // ターンの途中で控えた要対応・お知らせは、ターンが終わったここで送る
        .then(() => (e.agentId ? undefined : flushWake(caps, hubUrl)))
        .then(() => armFlush(caps, hubUrl))
        .catch(() => undefined);
    }
    return next(e);
  });

  // 文脈の圧縮の後は、前に送ったいまの状態が会話から消えるので、次の起こしで全部を出す
  // headless では mod が送った /compact も、エンジンの自動の圧縮も、ここで結果を受けて起こしを控える
  on("session.compact", async ($, e, next) => {
    const result = await next(e);
    if (e.agentId) return result;
    state.wakeQueue.fullBriefNext = true;
    if (reg.active && reg.hubUrl) {
      const ok = result.skip === undefined;
      await onSessionCompacted(makeCaps($), reg.hubUrl, {
        skip: result.skip,
        tokensBefore: ok ? result.tokensBefore : undefined,
        tokensAfter: ok ? result.tokensAfter : undefined,
        texts: ok ? result.messages.map((m) => m.text ?? "") : [],
      }).catch(() => undefined);
    }
    return result;
  });

  // CN-25: turn.step のたびに、その step のアシスタントの文を返事として記録する (メインのループだけ)。
  // turn.step はストリームのフックなので、塊をそのまま流し、結果の answer を記録する
  on("turn.step", async function* ($, e, next) {
    const result = yield* next(e);
    recordStepUsage(e.agentId, result?.usage);
    if (reg.active && reg.hubUrl && !e.agentId && result?.answer) {
      const caps = makeCaps($);
      void recordTurnStepReply(
        caps.fetch,
        reg.hubUrl,
        {
          text: result.answer,
          turnId: e.turnId,
          agentId: e.agentId,
        },
        caps.processRun,
      ).catch(() => undefined);
    }
    return result;
  });

  // G-01: 一覧から取り除く。FIX-33: ツール名が変わると本体が呼び直すので、外れた qt_* もここで見つける
  on("tool.list", async ($, e, next) => {
    if (!reg.active) return next(e);
    const res = await next(e);
    if (!res || !("value" in res) || !res.value) return res;
    restoreToolsIfMissing(
      $,
      res.value.map((t) => t.name),
    );
    const kept = new Set(applyG01(res.value.map((t) => t.name)));
    return { value: res.value.filter((t) => kept.has(t.name)) };
  });

  // G-06〜G-20: ツール実行そのものの判定。自前ツールの実行はこの下で受ける
  on("tool.call", async ($, e, next) => {
    await ensureActivated($);
    if (!reg.active) return next(e);
    const caps = makeCaps($);
    const input = toolArgs(e as unknown as Record<string, unknown>);
    const call = { tool: e.tool, input };
    if (/qt_exec_start$/.test(call.tool)) await ensureClaudeExecutorIds(caps, reg.hubUrl);
    const ctx: GuardContext = {
      // G-20: repo の根からの相対パスで対象を決める
      sessionRoot: reg.sessionRoot,
      projectPolicies: state.projectPolicies,
      nonQuartettoDirs: await nonQuartettoDirsOf($, call),
      usageLevel: currentUsage(CLAUDE_USAGE_POOL_ID)?.level,
      usageText: currentUsage(CLAUDE_USAGE_POOL_ID)
        ?.windows.map((w) => usageWindowText(w, new Date()))
        .join("・"),
      claudeExecutorIds: state.claudeExecutorIds,
      // G-08: マージのときだけ、人間の言いつけを Hub に問い合わせる
      mergeGrant: isMergeCall(call) ? await fetchMergeGrant(caps.fetch, reg.hubUrl) : null,
      // G-15: 節約の水準での qt_exec_start のときだけ、人間の言いつけを Hub に問い合わせる
      usageGrantedUntil:
        /qt_exec_start$/.test(call.tool) && currentUsage(CLAUDE_USAGE_POOL_ID)?.level !== "ok"
          ? await fetchUsageGrant(caps.fetch, reg.hubUrl)
          : null,
      // FIX-07: 作業ディレクトリは $.vcs.detect で求めた root (session.start で記録)
      runVerify: (rev) =>
        runCiVerify({
          run: caps.processRun,
          fetch: caps.fetch,
          hubUrl: reg.hubUrl,
          cwd: reg.sessionRoot ?? undefined,
          started: reg.verifyStarted,
          rev,
        }),
    };
    // 拒否の結果にも人間の発言を載せる (拒否が続くターンで発言が止まらないように)。メインのループだけ
    const finish = async <T>(result: T): Promise<T> => {
      if (e.agentId || !reg.hubUrl) return result;
      const delivery = await deliverPendingConsoleMessages(caps, reg.hubUrl).catch(() => null);
      return delivery ? withToolContext(result, delivery.appended) : result;
    };
    const syncDecision = checkToolCallSync(call, ctx);
    if (syncDecision.action !== "allow") return finish({ deny: syncDecision.reason });
    const g11 = await checkG11(call, ctx);
    if (g11 && g11.action !== "allow") return finish({ deny: g11.reason });
    // 届いた録画を Conductor が見ないまま Worker へ返す・受け取るのを止める
    if (!e.agentId) {
      const unseenVideos = await videoGuardRefusal(caps, reg.hubUrl, call).catch(() => null);
      if (unseenVideos) return finish({ deny: unseenVideos });
    }
    // サブエージェントの呼び出しは Conductor の返事と関係なく進むので止めない
    if (!e.agentId) {
      if (isConsoleReplyTool(e.tool) && reg.hubUrl) {
        const replyTo = typeof input.in_reply_to === "string" ? [input.in_reply_to] : [];
        const shown = state.unansweredConsole.items.map((m) => m.id);
        if (Array.isArray(input.image_paths)) {
          forgetViewedImagesForConsole(
            input.image_paths.filter((p): p is string => typeof p === "string"),
          );
        }
        await confirmByReply(caps, reg.hubUrl, [...shown, ...replyTo]).catch(() => 0);
      }
      const unanswered = checkUnansweredConsole(e.tool);
      if (unanswered) return finish(unanswered);
      const search = checkSearchGuard(e.tool, input);
      if (search) {
        // 止めた跡を Hub の出来事に残す。記録に失敗しても止めることは変えない
        if (reg.hubUrl) {
          void hubPost(caps.fetch, reg.hubUrl, "/v1/events", {
            type: "conductor.search_denied",
            payload: { tool: e.tool, count: state.searchCalls },
          }).catch(() => undefined);
        }
        return finish(search);
      }
      state.lastToolCallAt = Date.now();
    }
    const result = await next(e);
    // 受け取りの関門: Conductor が自分で開いた画像だけを、見た画像に数える
    if (!e.agentId && e.tool === "Read") {
      recordViewedRead(input, Date.now());
      if (reg.hubUrl) {
        await recordVideoSheetRead(caps, reg.hubUrl, input, new Date()).catch(() => undefined);
      }
      // 人間が Console で同じ画像を見られるよう、開いた画像はそのターンの返事に付ける
      noteViewedImageForConsole(input.file_path);
    }
    if (!e.agentId && isArtifactPublishCall(e.tool, input)) notePublishedArtifacts(result);
    // FIX-68: デプロイが通ったら、その対象を出した版として記録する (ブリーフの「未デプロイ」の基準)
    const command = typeof input.command === "string" ? input.command : "";
    const targets = e.tool === "Bash" ? deployTargetsOf(command) : [];
    if (
      targets.length > 0 &&
      reg.sessionRoot &&
      /Current Version ID/.test(JSON.stringify(result))
    ) {
      await recordDeployed(caps, reg.sessionRoot, targets, reg.hubUrl).catch(() => undefined);
      // デプロイ直後のスモーク: 本番の Console が読めるかをその場で確かめ、落ちたら起こす
      await smokeAfterDeploy(caps, reg.hubUrl, reg.sessionRoot).catch(() => undefined);
    }
    // FIX-57: メインのループでは、ツールの呼び出しが終わるたびに未読の発言を pick し、結果に載せて届ける
    return finish(result);
  }).catch((_$, e, next) =>
    next.called ? next(e) : { deny: "ガードの判定でエラーが発生したため拒否します" },
  );

  // 自前ツール (qt_*) の実行を受ける。ガードを通った呼び出しだけがここへ来る
  on("tool.call", { tool: OWN_TOOL_RE }, async ($, e, _next) => {
    if (!reg.active) return { deny: "quartetto のセッションではありません (CM-04)" };
    if (!reg.hubUrl) return { deny: "Hub URL が設定されていません" };
    const caps = makeCaps($);
    const name = e.tool.replace(`mcp__${PLUGIN_NAME}__`, "");
    const input = toolArgs(e as unknown as Record<string, unknown>);
    const toolUseId = (e as { tool_use_id?: string }).tool_use_id;
    if (isHubToolName(name)) {
      return {
        result: toToolResultText(
          await runHubTool(
            caps.fetch,
            reg.hubUrl,
            name,
            input,
            toolUseId,
            caps.processRun,
            caps.sessionRoot,
          ),
        ),
      };
    }
    if (isExecToolName(name)) {
      return { result: toToolResultText(await runExecTool(caps, reg.hubUrl, name, input)) };
    }
    if (isAcceptToolName(name)) {
      return { result: toToolResultText(await runAcceptTool(caps, reg.hubUrl, input)) };
    }
    if (isVideoToolName(name)) {
      return { result: toToolResultText(await runVideoFramesTool(caps, reg.hubUrl, input)) };
    }
    return { deny: `未知のツールです: ${e.tool}` };
  });
};
