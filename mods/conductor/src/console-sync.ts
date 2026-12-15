import { sessionPaths } from "@quartetto/core/pure/conductor-inbox";
// Console との会話の同期 (FIX-39, CN-13, CN-15, CN-16, CN-17)。
// 返事の記録・様子の更新・chat 発言の記録・最初のターンへの会話の差し込み。
import type { ConsoleConversationItem } from "@quartetto/core/pure/console";
import { consoleMessageHead, truncateLines } from "@quartetto/core/pure/console";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@quartetto/core/pure/console";
import type { HubFetch, ProcessRun } from "./caps.js";
import {
  extractImageMarkers,
  forgetViewedImagesForConsole,
  loadImages,
  makeImageLoader,
  takeViewedImagesForConsole,
} from "./console-images.js";
import { hubGet, hubPost, hubPut } from "./hub-client.js";
import { state } from "./state.js";

export const CONSOLE_CONTEXT_SECTION_NAME = "quartetto-console-conversation";

/** CN-15: conductor_state を更新する。heartbeat_at は毎回今の時刻 */
export async function updateConductorState(
  fetch: HubFetch,
  hubUrl: string,
  input: {
    state: "working" | "idle";
    turnStartedAt?: string | null;
    turnCompletedAt?: string | null;
    /** 省いたら今の上限表示を保つ。null で消す */
    usageLimitUntil?: string | null;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  state.conductorWorking = input.state === "working";
  if (input.turnCompletedAt) state.turnCompletedAt = input.turnCompletedAt;
  if (input.usageLimitUntil !== undefined) state.conductorUsageLimitUntil = input.usageLimitUntil;
  await hubPut(fetch, hubUrl, sessionPaths.state, {
    state: input.state,
    session_id: state.sessionId,
    turn_started_at: input.turnStartedAt ?? state.turnStartedAt,
    turn_completed_at: input.turnCompletedAt ?? state.turnCompletedAt,
    heartbeat_at: now.toISOString(),
    usage_limit_until: state.conductorUsageLimitUntil,
  });
}

/** CN-15: turn.start (メインのループだけ) で作業中にする */
export async function recordTurnStart(
  fetch: HubFetch,
  hubUrl: string,
  input: { agentId?: string; now?: Date } = {},
): Promise<boolean> {
  if (input.agentId) return false;
  const now = input.now ?? new Date();
  state.turnStartedAt = now.toISOString();
  await updateConductorState(fetch, hubUrl, {
    state: "working",
    turnStartedAt: state.turnStartedAt,
    now,
  }).catch(() => undefined);
  return true;
}

/** 本文の画像の印を読み、Hub へ送る本文 (印を除いたもの) と添付を作る。読めない画像は落とし、返事自体は壊さない */
export async function prepareReplyText(
  text: string,
  processRun?: ProcessRun,
  opts: { withViewed?: boolean; viewed?: string[] } = {},
): Promise<{ text: string; attachments: { mime: string; data_base64: string }[] }> {
  const extracted = extractImageMarkers(text);
  if (!processRun) return { text, attachments: [] };
  forgetViewedImagesForConsole(extracted.paths);
  const room = MAX_ATTACHMENTS_PER_MESSAGE - extracted.paths.length;
  const viewed = opts.withViewed
    ? takeViewedImagesForConsole(room)
    : (opts.viewed ?? []).filter((p) => !extracted.paths.includes(p)).slice(0, Math.max(0, room));
  const paths = [...extracted.paths, ...viewed];
  if (paths.length === 0) return { text, attachments: [] };
  const loaded = await loadImages(paths, makeImageLoader(processRun)).catch(() => ({
    attachments: [],
    warnings: [],
  }));
  // 印は Hub の本文には残さない (Console には添付として出る)
  return {
    text: extracted.paths.length > 0 ? extracted.text || text : text,
    attachments: loaded.attachments,
  };
}

/**
 * CN-25: turn.step のたびに、その step のアシスタントの文を返事として Hub に記録する。
 * 同じ turn_id の返事へ Hub 側で追記される。サブエージェント (agentId あり) の文は記録しない。
 * そのターンを起こしたのが Console の発言なら in_reply_to を付ける (控えは complete まで残す)。
 */
export async function recordTurnStepReply(
  fetch: HubFetch,
  hubUrl: string,
  input: { text?: string; turnId?: string; agentId?: string },
  processRun?: ProcessRun,
): Promise<boolean> {
  if (input.agentId) return false;
  if (!input.turnId) return false;
  if (!input.text || input.text.trim().length === 0) return false;
  const prepared = await prepareReplyText(input.text, processRun, { withViewed: true });
  if (prepared.text.trim().length === 0 && prepared.attachments.length === 0) return false;
  await hubPost(fetch, hubUrl, sessionPaths.output, {
    text: prepared.text || input.text,
    in_reply_to: state.pendingConsoleReplyTo,
    turn_id: input.turnId,
    ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
  });
  return true;
}

/**
 * CN-13 / CN-25: turn.complete で返事を確定し、様子を待機中にする (CN-15)。
 * step で記録済みなら確定だけを行う。記録が無ければ従来どおり answer を原文のまま
 * 1件の返事として足して確定する。そのターンを起こしたのが Console の発言なら
 * in_reply_to にその con_ の id が付く。
 */
export async function recordTurnComplete(
  fetch: HubFetch,
  hubUrl: string,
  input: { answer?: string; turnId?: string; agentId?: string; now?: Date },
  processRun?: ProcessRun,
): Promise<boolean> {
  if (input.agentId) return false;
  // 最後の文の後に開いた画像は、step の返事に付かなかった分。次のターンへ持ち越さない
  const leftover = takeViewedImagesForConsole(Number.POSITIVE_INFINITY);
  const hasAnswer = !!input.answer && input.answer.trim().length > 0;
  const turnId = input.turnId ?? null;
  if (!turnId && !hasAnswer) return false;
  const now = input.now ?? new Date();
  if (!input.agentId) state.turnCompletedAt = now.toISOString();
  let recorded = false;
  if (turnId) {
    const fin = (await hubPost(fetch, hubUrl, sessionPaths.finalize, {
      turn_id: turnId,
    }).catch(() => null)) as { finalized?: boolean } | null;
    recorded = fin?.finalized === true;
  }
  if (!recorded && hasAnswer) {
    const prepared = await prepareReplyText(input.answer as string, processRun, {
      viewed: leftover,
    });
    await hubPost(fetch, hubUrl, sessionPaths.output, {
      text: prepared.text || (input.answer as string),
      in_reply_to: state.pendingConsoleReplyTo,
      turn_id: turnId,
      finalized: true,
      ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
    });
    recorded = true;
  }
  if (turnId || recorded) state.pendingConsoleReplyTo = null;
  await updateConductorState(fetch, hubUrl, {
    state: "idle",
    turnCompletedAt: now.toISOString(),
    now,
  }).catch(() => undefined);
  return recorded;
}

/** CN-16: chat からの人間の発言を source: "chat" で会話に足す */
export async function recordChatMessage(
  fetch: HubFetch,
  hubUrl: string,
  text: string,
): Promise<boolean> {
  if (!text) return false;
  await hubPost(fetch, hubUrl, sessionPaths.input, { source: "chat", text });
  return true;
}

/** CN-17: セッション開始時に会話の直近と前のセッションを引いて控える */
export async function refreshConsoleContextCache(fetch: HubFetch, hubUrl: string): Promise<void> {
  try {
    const out = (await hubGet(fetch, hubUrl, sessionPaths.history)) as {
      items?: ConsoleConversationItem[];
      conductor?: { session_id?: string | null } | null;
    };
    state.consoleContextCache = {
      items: Array.isArray(out?.items) ? out.items : [],
      previousSessionId:
        typeof out?.conductor?.session_id === "string" ? out.conductor.session_id : null,
      fetched_at: new Date().toISOString(),
    };
  } catch {
    state.consoleContextCache = null;
  }
}

/** CN-17: 差し込む本文。Conductor の返事は先頭20行まで */
export function consoleContextText(): string | null {
  const cache = state.consoleContextCache;
  if (!cache || cache.items.length === 0) {
    return cache?.previousSessionId && cache.previousSessionId !== state.sessionId
      ? `前のセッション: ${cache.previousSessionId}`
      : null;
  }
  const lines: string[] = ["Console との会話（直近）:"];
  if (cache.previousSessionId && cache.previousSessionId !== state.sessionId) {
    lines.push(`前のセッション: ${cache.previousSessionId}`);
  }
  for (const item of cache.items.slice(-20)) {
    if (item.kind === "reply") {
      lines.push(`Conductor: ${truncateLines(item.text ?? "", 20).text}`);
    } else {
      const from = item.source === "chat" ? "人間（アプリから）" : "人間（Console）";
      const head = consoleMessageHead(item.action, item.ref);
      lines.push(`${from}: ${head ? `${head} ` : ""}${item.text ?? ""}`);
    }
  }
  return lines.join("\n");
}

/** CN-17: 最初のターンだけ差し込む。2回目以降は null */
export function takeFirstTurnConsoleContext(): string | null {
  if (state.consoleContextInjected) return null;
  const text = consoleContextText();
  if (text === null) return null;
  state.consoleContextInjected = true;
  return text;
}
