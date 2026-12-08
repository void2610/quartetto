// 見張りごと下りた Conductor でも、人間が ssh せず Console に書くだけで戻るよう中継エージェントに起こし直させる
import type { ReviveResult } from "@quartetto/core/pure/relay";
import { addConsoleReply, getConductorState } from "./console-service.js";
import { addEvent } from "./db/helpers.js";

/** Console の「止まっている」と見張りのしきい値 (CN-15) にそろえる */
export const REVIVE_STALE_MS = 5 * 60_000;
/** 起こし直した本体が heartbeat を出すまでの間に、続けて頼まない */
export const REVIVE_COOLDOWN_MS = 10 * 60_000;
export const REVIVE_REQUESTED_EVENT = "conductor.revive_requested";

/** host の中継エージェントへ起こし直しを頼む。届けられたら true */
export type ReviveSendFn = (host: string) => Promise<boolean>;

export type ReviveDecision =
  | { requested: true; host: string; sent: boolean }
  | {
      requested: false;
      reason: "alive" | "usage_limit" | "no_relay_host" | "cooldown";
    };

function jstHhmm(ms: number): string {
  return new Date(ms).toLocaleTimeString("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 起こし直しの先は、kind が conductor の executor の config.relay_host (Mac の名前を repo に書かない) */
async function conductorRelayHost(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT config FROM executors WHERE kind = 'conductor' AND enabled = 1 LIMIT 1")
    .first<{ config: string | null }>();
  try {
    const host = (JSON.parse(row?.config ?? "{}") as { relay_host?: unknown }).relay_host;
    return typeof host === "string" && host ? host : null;
  } catch {
    return null;
  }
}

export async function reviveConductorIfDown(
  db: D1Database,
  send: ReviveSendFn,
  nowMs: number = Date.now(),
): Promise<ReviveDecision> {
  const state = await getConductorState(db);
  const heartbeat = state?.heartbeat_at ? Date.parse(state.heartbeat_at) : Number.NaN;
  if (Number.isFinite(heartbeat) && nowMs - heartbeat < REVIVE_STALE_MS) {
    return { requested: false, reason: "alive" };
  }
  const limit = state?.usage_limit_until ? Date.parse(state.usage_limit_until) : Number.NaN;
  if (Number.isFinite(limit) && limit > nowMs) return { requested: false, reason: "usage_limit" };
  const host = await conductorRelayHost(db);
  if (!host) return { requested: false, reason: "no_relay_host" };
  const last = await db
    .prepare("SELECT created_at FROM events WHERE type = ? ORDER BY created_at DESC LIMIT 1")
    .bind(REVIVE_REQUESTED_EVENT)
    .first<{ created_at: string }>();
  if (last && nowMs - Date.parse(last.created_at) < REVIVE_COOLDOWN_MS) {
    return { requested: false, reason: "cooldown" };
  }
  const sent = await send(host).catch(() => false);
  await addEvent(db, {}, REVIVE_REQUESTED_EVENT, {
    host,
    sent,
    heartbeat_at: state?.heartbeat_at ?? null,
  });
  const since = Number.isFinite(heartbeat) ? `${jstHhmm(heartbeat)} から` : "";
  await addConsoleReply(db, {
    text: sent
      ? `Conductor が${since}止まっているので、${host} の中継エージェントに起こし直しを頼みました。`
      : `Conductor が${since}止まっていますが、${host} の中継エージェントにつながらず起こし直しを頼めませんでした。`,
    finalized: true,
  });
  return { requested: true, host, sent };
}

export function reviveResultText(host: string | null, result: ReviveResult): string {
  const where = host ?? "Conductor の Mac";
  const head = result.ok
    ? `${where} で Conductor を起こし直しました`
    : `${where} で Conductor を起こし直せませんでした`;
  return [head, ...result.lines.map((l) => `- ${l}`)].join("\n");
}
