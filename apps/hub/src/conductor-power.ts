// Conductor の起動と終了は、Conductor と別の launchd の仕事である中継エージェントにさせる (Conductor は自分を落とせない。G-16)
import type { PowerResult } from "@quartetto/core/pure/relay";
import { addConsoleReply, getConductorState } from "./console-service.js";
import { addEvent, now } from "./db/helpers.js";
import type { Env } from "./env.js";

/** Console の「止まっている」と見張りのしきい値 (CN-15) にそろえる */
export const REVIVE_STALE_MS = 5 * 60_000;
/** 起こし直した本体が heartbeat を出すまでの間に、続けて頼まない */
export const REVIVE_COOLDOWN_MS = 10 * 60_000;
export const REVIVE_REQUESTED_EVENT = "conductor.revive_requested";
export const STOP_REQUESTED_EVENT = "conductor.stop_requested";

export type PowerAction = "start" | "stop";

/** host の中継エージェントへ起動 (start) か終了 (stop) を頼む。届けられたら true */
export type PowerSendFn = (host: string, action: PowerAction) => Promise<boolean>;

/** RelayHub の /relay/:host/revive・stop を叩く送り手。中継の口が無い環境では null */
export function relayPowerSend(env: Env): PowerSendFn | null {
  const relay = env.RELAY_HUB;
  if (!relay) return null;
  return async (host, action) => {
    const path = action === "start" ? "revive" : "stop";
    const res = await relay.getByName(host).fetch(
      new Request(`https://relay/v1/relay/${encodeURIComponent(host)}/${path}`, {
        method: "POST",
      }),
    );
    return res.ok && ((await res.json()) as { sent?: unknown }).sent === true;
  };
}

export type ReviveDecision =
  | { requested: true; host: string; sent: boolean }
  | {
      requested: false;
      reason: "alive" | "stopped_by_human" | "usage_limit" | "no_relay_host" | "cooldown";
    };

export type PowerRequestResult = { ok: true; host: string } | { ok: false; error: string };

function jstHhmm(ms: number): string {
  return new Date(ms).toLocaleTimeString("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 頼む先は、kind が conductor のエージェントの config.relay_host (Mac の名前を repo に書かない) */
async function conductorRelayHost(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT config FROM agents WHERE kind = 'conductor' AND enabled = 1 LIMIT 1")
    .first<{ config: string | null }>();
  try {
    const host = (JSON.parse(row?.config ?? "{}") as { relay_host?: unknown }).relay_host;
    return typeof host === "string" && host ? host : null;
  } catch {
    return null;
  }
}

async function setStoppedByHuman(db: D1Database, at: string | null): Promise<void> {
  await db
    .prepare("UPDATE conductor_state SET stopped_by_human_at = ? WHERE id = 'conductor'")
    .bind(at)
    .run();
}

/** 人間が Console に書いたとき、止まっている Conductor を起こし直させる。人間が終了した間は起こさない */
export async function reviveConductorIfDown(
  db: D1Database,
  send: PowerSendFn,
  nowMs: number = Date.now(),
): Promise<ReviveDecision> {
  const state = await getConductorState(db);
  const heartbeat = state?.heartbeat_at ? Date.parse(state.heartbeat_at) : Number.NaN;
  if (Number.isFinite(heartbeat) && nowMs - heartbeat < REVIVE_STALE_MS) {
    return { requested: false, reason: "alive" };
  }
  if (state?.stopped_by_human_at) return { requested: false, reason: "stopped_by_human" };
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
  const sent = await send(host, "start").catch(() => false);
  await addEvent(db, {}, REVIVE_REQUESTED_EVENT, {
    host,
    sent,
    by: "message",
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

/** Console の起動・終了ボタン。結果は中継エージェントの返事として会話に出るので、ここでは頼めたかだけを返す */
export async function requestConductorPower(
  db: D1Database,
  action: PowerAction,
  send: PowerSendFn,
): Promise<PowerRequestResult> {
  const host = await conductorRelayHost(db);
  if (!host) {
    return {
      ok: false,
      error: "Conductor の中継名（エージェント conductor の relay_host）が登録されていません",
    };
  }
  const previous = (await getConductorState(db))?.stopped_by_human_at ?? null;
  // 頼む前に印を付け、終了で heartbeat が止まった直後の発言に起こし直させない
  await setStoppedByHuman(db, action === "stop" ? now() : null);
  const sent = await send(host, action).catch(() => false);
  await addEvent(db, {}, action === "stop" ? STOP_REQUESTED_EVENT : REVIVE_REQUESTED_EVENT, {
    host,
    sent,
    by: "button",
  });
  if (!sent) {
    await setStoppedByHuman(db, previous);
    return {
      ok: false,
      error: `${action === "stop" ? "終了" : "起動"}できませんでした（${host} の中継エージェントにつながっていません）`,
    };
  }
  return { ok: true, host };
}

export function reviveResultText(host: string | null, result: PowerResult): string {
  const where = host ?? "Conductor の Mac";
  const head = result.ok
    ? `${where} で Conductor を起こし直しました`
    : `${where} で Conductor を起こし直せませんでした`;
  return [head, ...result.lines.map((l) => `- ${l}`)].join("\n");
}

export function stopResultText(host: string | null, result: PowerResult): string {
  const where = host ?? "Conductor の Mac";
  const head = result.ok
    ? `${where} で Conductor を終了しました`
    : `${where} で Conductor を終了できませんでした`;
  return [head, ...result.lines.map((l) => `- ${l}`)].join("\n");
}
