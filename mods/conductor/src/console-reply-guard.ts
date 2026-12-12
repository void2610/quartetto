import { UNANSWERED_FREE_CALLS } from "@quartetto/core/pure/guard-rules";
// ターンの途中に渡した人間の発言へ、Conductor が作業を続ける前に返事をさせるガード
import { state } from "./state.js";

/** 返事を待たずに通すツールの呼び出しの数。渡した時点で並べて出していた呼び出しを止めないため */
export { UNANSWERED_FREE_CALLS };
/** 理由の文に出す本文の頭の長さ */
export const UNANSWERED_HEAD_CHARS = 40;

const REPLY_TOOL_RE = /qt_console_reply$/;
// 縮めた後は返事の道具の定義が外れていて、読み込む ToolSearch を止めると返事ができない
const SCHEMA_LOAD_TOOL = "ToolSearch";

export function isConsoleReplyTool(tool: string): boolean {
  return REPLY_TOOL_RE.test(tool);
}

/** ターンの途中にツールの結果の context で渡した発言を、未返事として控える */
export function markUnanswered(
  messages: readonly { id: string; action: string; ref: string | null; text: string | null }[],
): void {
  if (messages.length === 0) return;
  const known = new Set(state.unansweredConsole.items.map((m) => m.id));
  const added = messages
    .filter((m) => !known.has(m.id))
    .map((m) => {
      const body = [m.action, m.ref ?? "", m.text ?? ""].filter((p) => p.length > 0).join(" ");
      const head =
        body.length > UNANSWERED_HEAD_CHARS ? `${body.slice(0, UNANSWERED_HEAD_CHARS)}…` : body;
      return { id: m.id, head };
    });
  if (added.length === 0) return;
  // 新しい発言を渡したら、そこから数え直す
  state.unansweredConsole = { items: [...state.unansweredConsole.items, ...added], callsSince: 0 };
}

/** 返事をした (またはターンを終えて返事が記録された) ので控えを消す */
export function clearUnanswered(): void {
  state.unansweredConsole = { items: [], callsSince: 0 };
}

/**
 * メインのループのツールの呼び出しごとに判定する。返事のツールは控えを消して通す。
 * 未返事の発言があれば、渡してから UNANSWERED_FREE_CALLS 回までは通し、それ以降は止める
 */
export function checkUnansweredConsole(tool: string): { deny: string } | null {
  if (isConsoleReplyTool(tool)) {
    clearUnanswered();
    return null;
  }
  if (tool === SCHEMA_LOAD_TOOL) return null;
  const { items, callsSince } = state.unansweredConsole;
  if (items.length === 0) return null;
  const next = callsSince + 1;
  state.unansweredConsole = { items, callsSince: next };
  if (next <= UNANSWERED_FREE_CALLS) return null;
  const list = items.map((m) => `${m.id}「${m.head}」`).join("、");
  return {
    deny: `人間の発言に先に返事をすること。qt_console_reply で一言返してから作業を続ける（in_reply_to に発言の id）。未返事の発言: ${list}`,
  };
}
