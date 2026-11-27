// Quartetto Conductor mod の入口 (F-30)。各機能を登録する。
// $ は呼び出しの場所で $.noun.method(...) の形で使う (MR-08)。
import type { CommandEvent, Dollar, Register } from "claude-code";
import { CONTEXT_SECTION_NAME, contextSectionText, refreshContextCache } from "./lib/context.js";
import { execStatusForLease, registerExecTools } from "./lib/exec-tools.js";
import {
  type GuardContext,
  applyG01,
  checkG11,
  checkToolCallSync,
  checkToolCheck,
} from "./lib/guards.js";
import {
  type Mode,
  canHumanOnlyChange,
  consumeGrant,
  createGrant,
  findGrant,
  pruneGrants,
  revokeGrants,
} from "./lib/modes.js";
import { registerHubTools } from "./lib/tools.js";
import { openPane, refreshSummaryUi } from "./lib/ui.js";
import { recordUtteranceAsync } from "./lib/utterances.js";
import { startWakeLoop } from "./lib/wake.js";

export const register: Register = (on, options) => {
  const opts = options as { hub_url?: string; userConfig?: { hub_url?: string } };
  const hubUrl = opts.hub_url ?? opts.userConfig?.hub_url ?? "";
  let toolsRegistered = false;
  let wakeStarted = false;

  // セッション開始時は必ず think (MD-01)。Hub ツールもここで登録する (7.4)
  on("session.start", ($, e, next) => {
    $.state.mode = "think";
    $.state.grants = $.state.grants ?? [];
    if (hubUrl && !toolsRegistered) {
      registerHubTools($, hubUrl);
      toolsRegistered = true;
    }
    // CX-02: 文脈を取得してキャッシュする (非同期)
    if (hubUrl) {
      void refreshContextCache($, hubUrl);
      void refreshSummaryUi($, hubUrl);
      // WK-01: 起床ループを始める
      if (!wakeStarted) {
        // WK-03: アダプターの status を起床ループへ差し込む
        startWakeLoop($, hubUrl, {
          getExecStatus: (lease) => execStatusForLease($, hubUrl, lease),
        });
        wakeStarted = true;
      }
    }
    return next(e);
  });

  // UI-01: ペイン「Quartetto」の描画 (7.8)
  on("ui.render", ($, e, next) => {
    openPane($);
    return next(e);
  });

  // CX-01: prompt.compose で quartetto-context の節を追加する
  on("prompt.compose", ($, e, next) => {
    const sections = [
      ...(e.sections ?? []),
      { name: CONTEXT_SECTION_NAME, text: contextSectionText($) },
    ];
    return next({ ...e, sections });
  });

  // UT-01: 人間の発言を原文のまま記録する。送信は妨げない
  on("prompt.submit", ($, e, next) => {
    if (hubUrl && e.origin.kind === "composer" && e.text && !e.text.startsWith("[qt-wake]")) {
      recordUtteranceAsync($, hubUrl, {
        session_id: e.session_id ?? "unknown",
        text: e.text,
      });
    }
    return next(e);
  });

  // G-01: 一覧から取り除く
  on("tool.list", (_$, e, next) => {
    return next({ ...e, tools: applyG01(e.tools) });
  });

  // G-02 / G-03 / G-07: 外部に影響する操作の許可判定
  on("tool.check", ($, e, next) => {
    const ctx: GuardContext = {
      mode: $.state.mode ?? "think",
      grants: pruneGrants($.state.grants ?? [], new Date()),
      now: new Date(),
    };
    const decision = checkToolCheck({ tool: e.tool, input: e.input }, ctx);
    if (decision.action === "allow") {
      // MD-06: 許可を使った操作は Hub に grant.used として記録する
      const grant = findGrant(ctx.grants, e.tool, ctx.now);
      if (grant) {
        if (grant.once) $.state.grants = consumeGrant($.state.grants, grant.id);
        void $.tool
          .call({
            tool: "qt_event_add",
            input: {
              type: "grant.used",
              payload: { grant_id: grant.id, pattern: grant.pattern, tool: e.tool },
            },
          })
          .catch(() => undefined);
      }
      return next(e);
    }
    if (decision.action === "confirm") return { confirm: decision.reason };
    return { deny: decision.reason };
  }).catch((_$, e, next) =>
    next.called ? next(e) : { deny: "ガードの判定でエラーが発生したため拒否します (G-02)" },
  );

  // G-04〜G-12: ツール実行そのものの判定
  on("tool.call", async ($, e, next) => {
    const call = { tool: e.tool, input: e.input };
    const ctx: GuardContext = {
      mode: $.state.mode ?? "think",
      grants: $.state.grants ?? [],
      now: new Date(),
      runVerify: async () => {
        const result = await $.process.run("pnpm", ["verify"]);
        const tail = (result.stderr || result.stdout).split("\n").slice(-5).join("\n");
        return { ok: result.code === 0, stage: result.code === 0 ? "" : "verify", tail };
      },
    };
    // G-04 は realPath で解決してから判定する
    let resolvedPath: string | null = null;
    const targetPath = e.input.file_path;
    if (typeof targetPath === "string" && (e.tool === "Write" || e.tool === "Edit")) {
      try {
        const stat = await $.fs.stat(targetPath, { resolve: true });
        resolvedPath = stat.realPath;
        ctx.repoRoot = resolvedPath.split("/.claude/")[0];
      } catch {
        resolvedPath = null;
      }
    }
    const syncDecision = checkToolCallSync(call, ctx, resolvedPath);
    if (syncDecision.action !== "allow") return { deny: syncDecision.reason };
    const g11 = await checkG11(call, ctx);
    if (g11 && g11.action !== "allow") return { deny: g11.reason };
    return next(e);
  }).catch((_$, e, next) =>
    next.called ? next(e) : { deny: "ガードの判定でエラーが発生したため拒否します" },
  );

  // 7.3: モードと許可のコマンド。変えられるのは人間の入力だけ (MD-05)
  on("command.run", ($, e, next) => {
    const handled = handleCommand($, e);
    return handled !== null ? handled : next(e);
  });
};

function handleCommand($: Dollar, e: CommandEvent): unknown {
  if (!["qt-mode", "qt-allow", "qt-grants", "qt-revoke"].includes(e.command)) return null;
  if (!canHumanOnlyChange(e.origin.kind)) {
    return { deny: "モードと許可を変えられるのは人間の入力だけです (MD-05)" };
  }
  const now = new Date();
  switch (e.command) {
    case "qt-mode": {
      const mode = e.args[0] as Mode | undefined;
      if (mode !== "think" && mode !== "build") return { deny: "使い方: /qt-mode think|build" };
      $.state.mode = mode;
      $.ui.toast(`モードを ${mode} に切り替えました`);
      $.ui.status(`quartetto: ${mode}`);
      return { handled: true };
    }
    case "qt-allow": {
      const pattern = e.args[0];
      if (!pattern) return { deny: "使い方: /qt-allow <ツール名かパターン> [--for 30m] [--once]" };
      let forMinutes: number | undefined;
      let once = false;
      for (let i = 1; i < e.args.length; i++) {
        if (e.args[i] === "--for") {
          const match = (e.args[++i] ?? "").match(/^(\d+)m$/);
          if (match) forMinutes = Number(match[1]);
        } else if (e.args[i] === "--once") {
          once = true;
        }
      }
      const grant = createGrant(pattern, now, { forMinutes, once });
      $.state.grants = [...pruneGrants($.state.grants ?? [], now), grant];
      $.ui.toast(`許可しました: ${pattern} (${grant.expires_at} まで${once ? "、1回限り" : ""})`);
      return { handled: true };
    }
    case "qt-grants": {
      const grants = pruneGrants($.state.grants ?? [], now);
      $.state.grants = grants;
      const lines = grants.map(
        (g) => `${g.id} ${g.pattern} expires=${g.expires_at}${g.once ? " once" : ""}`,
      );
      $.ui.toast(lines.length ? lines.join("\n") : "有効な許可はありません");
      return { handled: true, grants };
    }
    case "qt-revoke": {
      const idOrAll = e.args[0];
      if (!idOrAll) return { deny: "使い方: /qt-revoke <id|all>" };
      $.state.grants = revokeGrants($.state.grants ?? [], idOrAll);
      $.ui.toast("許可を取り消しました");
      return { handled: true };
    }
    default:
      return null;
  }
}
