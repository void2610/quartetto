import { sessionPaths } from "@quartetto/core/pure/conductor-inbox";
// 発言が Conductor に長く届かないとき、Console にそのことを出す
import type { Caps } from "./caps.js";
import { hubPost } from "./hub-client.js";
import { state } from "./state.js";

/** この時間たっても届いていない発言があれば Console に出す */
export const STALE_NOTICE_MS = 5 * 60_000;
export const STALE_NOTICE_TEXT =
  "Conductor が作業中で、いただいた発言がまだ届いていません。作業のひと区切りで読み、順に返事をします";

/** 届いたと確かめられていない人間の発言が5分を超えたら、Conductor の作業中の間だけ1回出す。出せたら true */
export async function noticeStaleHumans(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<boolean> {
  if (!state.conductorWorking) return false;
  const q = state.wakeQueue;
  const waiting = [...q.items, ...(q.inflight?.events ?? [])].filter(
    (e) =>
      e.category === "human" &&
      e.messageId !== undefined &&
      now - e.firstAt >= STALE_NOTICE_MS &&
      !state.staleNoticed.includes(e.messageId),
  );
  if (waiting.length === 0) return false;
  const posted = await hubPost(caps.fetch, hubUrl, sessionPaths.output, {
    text: STALE_NOTICE_TEXT,
    finalized: true,
  }).catch(() => null);
  if (!posted) return false;
  state.staleNoticed = [...state.staleNoticed, ...waiting.map((e) => e.messageId as string)].slice(
    -200,
  );
  return true;
}
