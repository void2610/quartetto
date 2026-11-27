// Quartetto Conductor mod の入口 (F-30)。各機能を登録する。
// $ の呼び出しはこのファイルに閉じ、機能ファイルへは caps.ts の関数だけを渡す (MR-08)。
// 状態は state.ts のモジュール値として持つ (実物の $ に state という名詞はない)。
import type { EngineInterface, Register, RenderElement } from "claude-code";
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
} from "./lib/guards.js";
import { createCurlHubFetch } from "./lib/hub-client.js";
import {
  type Mode,
  canHumanOnlyChange,
  consumeGrant,
  createGrant,
  findGrant,
  pruneGrants,
  revokeGrants,
} from "./lib/modes.js";
import { isQuartettoRemote } from "./lib/session-gate.js";
import { maybeSetupSsh } from "./lib/ssh-setup.js";
import { resetForSessionStart, state } from "./lib/state.js";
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
    fetch: createCurlHubFetch((argv, init) => $.process.run(argv, init)),
    processRun: (argv, init) => $.process.run(argv, init),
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

async function registerTools($: EngineInterface): Promise<void> {
  if (reg.toolsRegistered) return;
  reg.toolsRegistered = true;
  for (const spec of [...hubToolSpecs(), ...EXEC_TOOLS]) {
    await $.tool.register({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema as unknown as Record<string, unknown>,
    });
  }
  for (const name of ["qt-mode", "qt-allow", "qt-grants", "qt-revoke"]) {
    await $.command.register({ name, description: `Quartetto: ${name}` });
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

export const register: Register = (on, options) => {
  const opts = options as { hub_url?: string; userConfig?: { hub_url?: string } };
  const hubUrl = opts.hub_url ?? opts.userConfig?.hub_url ?? "";
  reg.hubUrl = hubUrl;

  // セッション開始時は必ず think (MD-01)。Hub ツールもここで登録する (7.4)
  on("session.start", async ($, e, next) => {
    resetForSessionStart();
    // CM-04: quartetto のセッションでだけ有効にする。それ以外では何もしない
    reg.active = await detectQuartettoSession($, e.cwd);
    if (!reg.active) return next(e);
    await registerTools($);
    if (hubUrl) {
      const caps = makeCaps($);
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
      // WK-01: 起床ループを始める
      ensureWake($);
      // RL-07: SSH の準備 (一時鍵・証明書・~/.ssh/config)
      void maybeSetupSsh(caps, hubUrl).catch(() => undefined);
    }
    return next(e);
  });

  // UI-01 / UI-02: ペインと AbovePrompt の帯の描画
  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (!reg.active) return next(e);
    const rest = await next(e);
    const ui = $.ui.resolve(e);
    const band = h(
      ui.Text,
      { dimColor: true },
      abovePromptText(state.mode, state.grants, new Date()),
    );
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

  // UT-01: 人間の発言を原文のまま記録する。送信は妨げない
  on("prompt.submit", ($, e, next) => {
    if (!reg.active) return next(e);
    ensureWake($);
    if (hubUrl && e.origin.kind === "composer" && e.text && !e.text.startsWith("[qt-wake]")) {
      const caps = makeCaps($);
      recordUtteranceAsync(caps.fetch, caps.modelComplete, reg.sessionModel, hubUrl, {
        session_id: "unknown",
        text: e.text,
      });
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
      mode: state.mode,
      grants: pruneGrants(state.grants, new Date()),
      now: new Date(),
    };
    const decision = checkToolCheck(
      { tool: e.tool, input: (e.input ?? {}) as Record<string, unknown> },
      ctx,
    );
    if (decision.action === "allow") {
      // MD-06: 許可を使った操作は Hub に grant.used として記録する
      const grant = findGrant(ctx.grants, e.tool, ctx.now);
      if (grant) {
        if (grant.once) state.grants = consumeGrant(state.grants, grant.id);
        if (hubUrl) {
          const caps = makeCaps($);
          void runHubTool(
            caps.fetch,
            hubUrl,
            "qt_event_add",
            {
              type: "grant.used",
              payload: { grant_id: grant.id, pattern: grant.pattern, tool: e.tool },
            },
            `grant-${grant.id}`,
          ).catch(() => undefined);
        }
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
      mode: state.mode,
      grants: state.grants,
      now: new Date(),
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
    return next(e);
  }).catch((_$, e, next) =>
    next.called ? next(e) : { deny: "ガードの判定でエラーが発生したため拒否します" },
  );

  // 自前ツール (qt_*) の実行を受ける。ガードを通った呼び出しだけがここへ来る
  on("tool.call", { tool: OWN_TOOL_RE }, async ($, e, _next) => {
    if (!reg.active) return { deny: "quartetto のセッションではありません (CM-04)" };
    if (!hubUrl) return { deny: "Hub URL が設定されていません" };
    const caps = makeCaps($);
    const name = e.tool.replace(`mcp__${PLUGIN_NAME}__`, "");
    const input = toolArgs(e as unknown as Record<string, unknown>);
    const toolUseId = (e as { tool_use_id?: string }).tool_use_id;
    if (isHubToolName(name)) {
      return { result: await runHubTool(caps.fetch, hubUrl, name, input, toolUseId) };
    }
    if (isExecToolName(name)) {
      return { result: await runExecTool(caps, hubUrl, name, input) };
    }
    return { deny: `未知のツールです: ${e.tool}` };
  });

  // 7.3: モードと許可のコマンド。変えられるのは人間の入力だけ (MD-05)
  on("command.run", { command: "qt-mode" }, ($, e, _next) => {
    if (!canHumanOnlyChange(e.origin.kind)) {
      return { text: "モードと許可を変えられるのは人間の入力だけです (MD-05)" };
    }
    const mode = e.args.trim().split(/\s+/)[0] as Mode | undefined;
    if (mode !== "think" && mode !== "build") return { text: "使い方: /qt-mode think|build" };
    state.mode = mode;
    $.ui.toast(`モードを ${mode} に切り替えました`);
    $.ui.status(`quartetto: ${mode}`);
    return { text: `モードを ${mode} に切り替えました` };
  });

  on("command.run", { command: "qt-allow" }, ($, e, _next) => {
    if (!canHumanOnlyChange(e.origin.kind)) {
      return { text: "モードと許可を変えられるのは人間の入力だけです (MD-05)" };
    }
    const args = e.args.trim().split(/\s+/).filter(Boolean);
    const pattern = args[0];
    if (!pattern) return { text: "使い方: /qt-allow <ツール名かパターン> [--for 30m] [--once]" };
    let forMinutes: number | undefined;
    let once = false;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--for") {
        const match = (args[++i] ?? "").match(/^(\d+)m$/);
        if (match) forMinutes = Number(match[1]);
      } else if (args[i] === "--once") {
        once = true;
      }
    }
    const now = new Date();
    const grant = createGrant(pattern, now, { forMinutes, once });
    state.grants = [...pruneGrants(state.grants, now), grant];
    $.ui.toast(`許可しました: ${pattern} (${grant.expires_at} まで${once ? "、1回限り" : ""})`);
    return { text: `許可しました: ${pattern} (${grant.expires_at} まで)` };
  });

  on("command.run", { command: "qt-grants" }, ($, _e, _next) => {
    const grants = pruneGrants(state.grants, new Date());
    state.grants = grants;
    const lines = grants.map(
      (g) => `${g.id} ${g.pattern} expires=${g.expires_at}${g.once ? " once" : ""}`,
    );
    return { text: lines.length ? lines.join("\n") : "有効な許可はありません" };
  });

  on("command.run", { command: "qt-revoke" }, ($, e, _next) => {
    if (!canHumanOnlyChange(e.origin.kind)) {
      return { text: "モードと許可を変えられるのは人間の入力だけです (MD-05)" };
    }
    const idOrAll = e.args.trim().split(/\s+/)[0];
    if (!idOrAll) return { text: "使い方: /qt-revoke <id|all>" };
    state.grants = revokeGrants(state.grants, idOrAll);
    $.ui.toast("許可を取り消しました");
    return { text: "許可を取り消しました" };
  });
};
