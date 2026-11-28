// Quartetto Conductor mod の入口 (F-30)。各機能を登録する。
// $ の呼び出しはこのファイルに閉じ、機能ファイルへは caps.ts の関数だけを渡す (MR-08)。
// 状態は state.ts のモジュール値として持つ (実物の $ に state という名詞はない)。
import { generateId } from "./lib/pure/index.js";
import { branchPolicyOf } from "./lib/pure/executor.js";
import type { EngineInterface, Register, RenderElement } from "claude-code";
import {
  type Authorization,
  createAuthorization,
  findAuthorization,
  isHumanUtterance,
  isScope,
  pruneAuthorizations,
  revokeAuthorizations,
  validateQuote,
} from "./lib/authorizations.js";
import type { Caps } from "./lib/caps.js";
import { CONTEXT_SECTION_NAME, contextSectionText, refreshContextCache } from "./lib/context.js";
import {
  EXEC_TOOLS,
  execSendForLease,
  execStatusForLease,
  isExecToolName,
  runExecTool,
} from "./lib/exec-tools.js";
import {
  type GuardContext,
  applyG01,
  checkG11,
  checkToolCallSync,
  checkToolCheck,
  isDeployCommand,
  isExternalImpactTool,
  isReadOnlyCommand,
} from "./lib/guards.js";
import { type SelfHost, detectSelfHost } from "./lib/host-shell.js";
import { createCurlHubFetch, hubGet } from "./lib/hub-client.js";
import { readHubToken, resolveHubTokenFile } from "./lib/hub-token.js";
import { DEFAULT_HUB_URL, resolveHubUrl } from "./lib/hub-url.js";
import { closeLeftoverRelayStreams } from "./lib/relay-cleanup.js";
import { isQuartettoRemote } from "./lib/session-gate.js";
import { maybeSetupSsh } from "./lib/ssh-setup.js";
import { resetForSessionStart, state } from "./lib/state.js";
import { toToolResultText } from "./lib/tool-result.js";
import { hubToolSpecs, isHubToolName, runHubTool } from "./lib/tools.js";
import { abovePromptText, paneLines, refreshSummaryUi } from "./lib/ui.js";
import { recordUtteranceAsync } from "./lib/utterances.js";
import { startWakeLoop } from "./lib/wake.js";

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
    vcsDetect: (input) => $.vcs.detect(input),
    fsWrite: (path, text) => $.fs.write(path, text),
    fsRead: (path) => $.fs.read(path) as Promise<string>,
    fsExists: (path) => $.fs.exists(path),
    promptSubmit: (text) => $.prompt.submit({ text }),
    uiLog: (text, options) => $.ui.log(text, options),
    uiStatus: (text) => $.ui.status(text),
    uiToast: (text, options) => $.ui.toast(text, options),
    clockEvery: (ms, fn) => $.clock.every(ms, fn),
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
  wakeStarted: false,
  sessionModel: "haiku",
  /** CM-04: sample-team/quartetto のセッションかどうか。session.start で判定する */
  active: false,
  /** セッションの作業コピーの root (G-04 の比較用)。session.start で記録する */
  sessionRoot: null as string | null,
};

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

/** FIX-26 (G-06): Hub の projects から branch_policy を引いて state に控える */
async function refreshProjectPolicies(caps: Caps, hubUrl: string): Promise<void> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/projects", { limit: "500" })) as {
    items?: { repo?: unknown; config?: unknown }[];
  };
  const policies: Record<string, "pr" | "direct"> = {};
  for (const p of out.items ?? []) {
    const repo = typeof p.repo === "string" ? p.repo : "";
    const policy = branchPolicyOf(p.config);
    if (repo && policy) policies[repo] = policy.mode;
  }
  state.projectPolicies = policies;
}

/** 7.3 (MD-02 / MD-04): 許可を取る・取り消すツール。人間が打つコマンドは置かない (MD-01) */
const AUTHORIZE_TOOLS = [
  {
    name: "qt_authorize",
    description:
      "人間の指示の原文の一部 (quote、10文字以上) を示して scope の許可を取る (7.3)。scope は write / push_deploy / external",
    inputSchema: {
      type: "object",
      properties: { scope: { type: "string" }, quote: { type: "string" } },
      required: ["scope", "quote"],
    },
  },
  {
    name: "qt_revoke",
    description: "許可を取り消す (MD-04)。id か all: true を指定する",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, all: { type: "boolean" } },
    },
  },
] as const;

export function isAuthorizeToolName(name: string): boolean {
  return name === "qt_authorize" || name === "qt_revoke";
}

/** MD-05: 許可の作成と使用を Hub の全体イベントに記録する */
function recordAuthorizationEvent(
  $: EngineInterface,
  type: "grant.created" | "grant.used",
  auth: Authorization,
  tool?: string,
): void {
  if (!reg.hubUrl) return;
  const caps = makeCaps($);
  void runHubTool(caps.fetch, reg.hubUrl, "qt_event_add", {
    type,
    payload: {
      authorization_id: auth.id,
      scope: auth.scope,
      quote: auth.quote,
      ...(tool ? { tool } : {}),
    },
  }).catch(() => undefined);
}

/** qt_authorize / qt_revoke の実行 (7.3) */
async function runAuthorizeTool(
  $: EngineInterface,
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (name === "qt_authorize") {
    if (!isScope(input.scope)) {
      return {
        error: {
          code: "validation_failed",
          message: "scope は write / push_deploy / external のいずれかです",
        },
      };
    }
    if (typeof input.quote !== "string") {
      return { error: { code: "validation_failed", message: "quote が必要です" } };
    }
    const now = new Date();
    const verdict = validateQuote(state.humanUtterances, input.quote, now);
    if (!verdict.ok) {
      return { error: { code: "requirements_unmet", message: verdict.reason } };
    }
    const auth = createAuthorization(input.scope, input.quote, verdict.utterance.id, now);
    state.authorizations = [...pruneAuthorizations(state.authorizations, now), auth];
    recordAuthorizationEvent($, "grant.created", auth);
    return { authorization: auth };
  }
  const target = input.all === true ? "all" : typeof input.id === "string" ? input.id : "";
  if (!target) {
    return {
      error: { code: "validation_failed", message: "id か all: true を指定してください" },
    };
  }
  const before = state.authorizations.length;
  state.authorizations = revokeAuthorizations(state.authorizations, target);
  return { revoked: before - state.authorizations.length };
}

async function registerTools($: EngineInterface): Promise<void> {
  if (reg.toolsRegistered) return;
  reg.toolsRegistered = true;
  for (const spec of [...hubToolSpecs(), ...EXEC_TOOLS, ...AUTHORIZE_TOOLS]) {
    await $.tool.register({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema as unknown as Record<string, unknown>,
    });
  }
}

function ensureWake($: EngineInterface): void {
  if (reg.wakeStarted || !reg.hubUrl) return;
  reg.wakeStarted = true;
  const caps = makeCaps($);
  // WK-03: アダプターの status を起床ループへ差し込む
  startWakeLoop(caps, reg.hubUrl, {
    getExecStatus: (lease) => execStatusForLease(caps, reg.hubUrl, lease),
    sendExec: (lease, text) => execSendForLease(caps, reg.hubUrl, lease, text),
  });
}

export const register: Register = (on, _options) => {
  // FIX-25 / CM-02: Hub の URL は既定値を持ち、userConfig は使わない。
  // 環境変数 QT_HUB_URL の上書きは session.start で読む
  reg.hubUrl = DEFAULT_HUB_URL;

  // セッション開始時: 許可と発言の控えを持ち直す (MD-03)。Hub ツールもここで登録する (7.4)
  on("session.start", async ($, e, next) => {
    resetForSessionStart();
    // CM-04: quartetto のセッションでだけ有効にする。それ以外では何もしない
    reg.active = await detectQuartettoSession($, e.cwd);
    if (!reg.active) return next(e);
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
      // WK-01: 起床ループを始める
      ensureWake($);
      // RL-07: SSH の準備 (一時鍵・証明書・~/.ssh/config)
      void maybeSetupSsh(caps, hubUrl).catch(() => undefined);
      // FIX-30 (4): 前のセッションで閉じ損ねた中継ストリームを片付ける
      void closeLeftoverRelayStreams(caps, hubUrl)
        .then((n) => {
          if (n > 0) return caps.uiLog(`quartetto: 閉じ損ねた中継ストリームを ${n} 件閉じました`);
        })
        .catch(() => undefined);
    }
    return next(e);
  });

  // UI-01 / UI-02: ペインと AbovePrompt の帯の描画
  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (!reg.active) return next(e);
    const rest = await next(e);
    const ui = $.ui.resolve(e);
    const band = h(ui.Text, { dimColor: true }, abovePromptText(state.authorizations, new Date()));
    return h(ui.Box, { flexDirection: "column" }, rest, band) as RenderElement;
  });

  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (!reg.active || (e as { requestId?: string }).requestId !== "quartetto") {
      return (await next(e)) as RenderElement;
    }
    const ui = $.ui.resolve(e);
    const rest = await next(e);
    const lines = paneLines(new Date()).map((line) => h(ui.Text, null, line));
    return h(ui.Box, { flexDirection: "column" }, rest, ...lines) as RenderElement;
  });

  // CX-01: prompt.context に quartetto-context のブロックを足す (実物に prompt.compose はない)
  on("prompt.context", (_$, e, next) => {
    if (!reg.active) return next(e);
    return next({
      ...e,
      blocks: [...e.blocks, { name: CONTEXT_SECTION_NAME, text: contextSectionText() }],
    });
  });

  // UT-01: 人間の発言を原文のまま記録する。送信は妨げない。
  // MD-03 の照合用にセッション内の控えも持つ ([qt-wake] は人間の発言に数えない)
  on("prompt.submit", ($, e, next) => {
    if (!reg.active) return next(e);
    ensureWake($);
    if (e.text && isHumanUtterance(e.origin.kind, e.text)) {
      state.humanUtterances = [
        ...state.humanUtterances,
        { id: generateId("utterance"), text: e.text, at: new Date().toISOString() },
      ].slice(-200);
      if (reg.hubUrl) {
        const caps = makeCaps($);
        recordUtteranceAsync(caps.fetch, caps.modelComplete, reg.sessionModel, reg.hubUrl, {
          session_id: "unknown",
          text: e.text,
        });
      }
    }
    return next(e);
  });

  // G-01: 一覧から取り除く
  on("tool.list", async (_$, e, next) => {
    if (!reg.active) return next(e);
    const res = await next(e);
    if (!res || !("value" in res) || !res.value) return res;
    const kept = new Set(applyG01(res.value.map((t) => t.name)));
    return { value: res.value.filter((t) => kept.has(t.name)) };
  });

  // G-02 / G-03 / G-07: 外部に影響する操作の許可判定
  on("tool.check", ($, e, next) => {
    if (!reg.active) return next(e);
    const ctx: GuardContext = {
      authorizations: pruneAuthorizations(state.authorizations, new Date()),
      now: new Date(),
      projectPolicies: state.projectPolicies,
    };
    const decision = checkToolCheck(
      { tool: e.tool, input: (e.input ?? {}) as Record<string, unknown> },
      ctx,
    );
    if (decision.action === "allow") {
      // MD-05: 許可を使った操作は Hub に grant.used として記録する
      if (isExternalImpactTool(e.tool)) {
        const auth = findAuthorization(ctx.authorizations, "external", ctx.now);
        if (auth) recordAuthorizationEvent($, "grant.used", auth, e.tool);
      }
      return { decision: "allow" };
    }
    if (decision.action === "confirm") return { decision: "ask", reason: decision.reason };
    return { decision: "deny", reason: decision.reason };
  }).catch((_$, e, next) =>
    next.called
      ? next(e)
      : { decision: "deny", reason: "ガードの判定でエラーが発生したため拒否します (G-02)" },
  );

  // G-04〜G-12: ツール実行そのものの判定。自前ツールの実行はこの下で受ける
  on("tool.call", async ($, e, next) => {
    if (!reg.active) return next(e);
    const caps = makeCaps($);
    const input = toolArgs(e as unknown as Record<string, unknown>);
    const call = { tool: e.tool, input };
    const ctx: GuardContext = {
      authorizations: state.authorizations,
      now: new Date(),
      projectPolicies: state.projectPolicies,
      runVerify: async () => {
        // FIX-07: 作業ディレクトリは $.vcs.detect で求めた root (session.start で記録)
        const init = reg.sessionRoot ? { cwd: reg.sessionRoot } : undefined;
        const result = await caps.processRun(["pnpm", "verify"], init);
        const tail = (result.stderr || result.stdout).split("\n").slice(-5).join("\n");
        return { ok: result.exitCode === 0, stage: result.exitCode === 0 ? "" : "verify", tail };
      },
    };
    // G-04: 書き込み先がセッションのリポジトリ内かどうかを $.vcs.detect で判定する (FIX-12)
    let targetInRepo: boolean | null = null;
    const targetPath = input.file_path;
    if (typeof targetPath === "string" && (e.tool === "Write" || e.tool === "Edit")) {
      try {
        const copy = await caps.vcsDetect({ path: targetPath });
        targetInRepo =
          copy !== null &&
          reg.sessionRoot !== null &&
          (copy.root === reg.sessionRoot || copy.mainRoot === reg.sessionRoot);
      } catch {
        targetInRepo = null;
      }
    }
    const syncDecision = checkToolCallSync(call, ctx, targetInRepo);
    if (syncDecision.action !== "allow") return { deny: syncDecision.reason };
    const g11 = await checkG11(call, ctx);
    if (g11 && g11.action !== "allow") return { deny: g11.reason };
    // MD-05: 許可を使って通った書き込み・push は grant.used として記録する
    const bash = typeof input.command === "string" ? input.command : "";
    let usedAuth: Authorization | null = null;
    if (isDeployCommand(bash)) {
      usedAuth = findAuthorization(ctx.authorizations, "push_deploy", ctx.now);
    } else if (["Write", "Edit", "NotebookEdit"].includes(e.tool)) {
      usedAuth = findAuthorization(ctx.authorizations, "write", ctx.now);
    } else if (e.tool === "Bash" && bash && !isReadOnlyCommand(bash)) {
      usedAuth = findAuthorization(ctx.authorizations, "write", ctx.now);
    }
    if (usedAuth) recordAuthorizationEvent($, "grant.used", usedAuth, e.tool);
    return next(e);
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
    if (isAuthorizeToolName(name)) {
      return { result: toToolResultText(await runAuthorizeTool($, name, input)) };
    }
    if (isHubToolName(name)) {
      return {
        result: toToolResultText(await runHubTool(caps.fetch, reg.hubUrl, name, input, toolUseId)),
      };
    }
    if (isExecToolName(name)) {
      return { result: toToolResultText(await runExecTool(caps, reg.hubUrl, name, input)) };
    }
    return { deny: `未知のツールです: ${e.tool}` };
  });
};
