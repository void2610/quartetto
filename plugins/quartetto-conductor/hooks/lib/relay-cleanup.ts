// FIX-30 (4): Conductor の起動時に、開いたまま閉じられていない中継ストリームを片付ける。
// Hub の全体イベント (relay.open / relay.close) から、対応する close が無い open を特定する。
// RL-06 の無通信 10 分で Hub 側も掃除するため、それより新しい open は
// 使用中の可能性があるとして触らない。
import type { Caps } from "./caps.js";
import { hubGet, hubPost } from "./hub-client.js";

/** これより古い開きっぱなしだけを片付ける (RL-06 の無通信 10 分に合わせる) */
export const LEFTOVER_MIN_AGE_MS = 10 * 60 * 1000;

interface RelayEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  created_at?: string;
}

export interface LeftoverStream {
  host: string;
  stream: string;
}

/** relay.open に対応する relay.close が無いストリームのうち、minAgeMs より古いものを返す */
export function leftoverStreams(
  events: RelayEvent[],
  nowMs: number,
  minAgeMs: number = LEFTOVER_MIN_AGE_MS,
): LeftoverStream[] {
  const closed = new Set<string>();
  for (const ev of events) {
    if (ev.type !== "relay.close") continue;
    const host = String(ev.payload.host ?? "");
    const stream = String(ev.payload.stream ?? "");
    if (host && stream) closed.add(`${host}/${stream}`);
  }
  const out: LeftoverStream[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    if (ev.type !== "relay.open") continue;
    const host = String(ev.payload.host ?? "");
    const stream = String(ev.payload.stream ?? "");
    if (!host || !stream) continue;
    const key = `${host}/${stream}`;
    if (closed.has(key) || seen.has(key)) continue;
    const openedAt = ev.created_at ? Date.parse(ev.created_at) : Number.NaN;
    if (Number.isFinite(openedAt) && nowMs - openedAt < minAgeMs) continue;
    seen.add(key);
    out.push({ host, stream });
  }
  return out;
}

/** 全体イベントを読み、開きっぱなしのストリームを Hub の close エンドポイントで閉じる */
export async function closeLeftoverRelayStreams(
  caps: Caps,
  hubUrl: string,
  now: Date = new Date(),
): Promise<number> {
  const events: RelayEvent[] = [];
  let cursor = 0;
  for (;;) {
    const out = (await hubGet(caps.fetch, hubUrl, "/v1/events", {
      after: String(cursor),
      limit: "500",
    })) as { items?: RelayEvent[] };
    const items = out.items ?? [];
    if (items.length === 0) break;
    events.push(...items);
    cursor = Math.max(cursor, ...items.map((e) => e.seq));
    if (items.length < 500) break;
  }
  const leftovers = leftoverStreams(events, now.getTime());
  for (const { host, stream } of leftovers) {
    await hubPost(
      caps.fetch,
      hubUrl,
      `/v1/relay/${encodeURIComponent(host)}/${encodeURIComponent(stream)}/close`,
      {},
    );
  }
  return leftovers.length;
}
