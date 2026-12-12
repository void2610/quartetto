import {
  type ConductorState,
  type ConsoleEventItem,
  conductorUsageLimitUntil,
  isConductorStale,
} from "@quartetto/core/pure/console";
import { formatHm } from "./view-format.js";

/** CN-15: Conductor の様子。heartbeat が 5 分より古ければ「止まっている」を目立たせる */
export function conductorStatusText(conductor: ConductorState | null, now: Date): string {
  if (!conductor) return "";
  const limitUntil = conductorUsageLimitUntil(conductor, now);
  if (limitUntil) return `Conductor：上限で止まっている（${formatHm(limitUntil)} まで）`;
  if (isConductorStale(conductor, now)) return "Conductor が止まっている";
  if (conductor.state === "working") {
    return conductor.turn_started_at
      ? `Conductor：作業中（${formatHm(conductor.turn_started_at)} から）`
      : "Conductor：作業中";
  }
  return conductor.turn_completed_at
    ? `Conductor：待機中（最後の返事 ${formatHm(conductor.turn_completed_at)}）`
    : "Conductor：待機中";
}

export type ConductorPowerAction = "start" | "stop";

/** 起動・終了を押してから結果が出るまでの間の印 (押した時刻はブラウザの時計) */
export interface ConductorPowerPending {
  action: ConductorPowerAction;
  at: string;
}

/** 見出し行の起動・終了の状態 (ConductorPower.dc.html の 6 つから「頼めなかった」を除いたもの) */
export type ConductorPowerView =
  | { kind: "running" }
  | { kind: "stopped"; at: string }
  | { kind: "stale"; since: string | null }
  | { kind: "stopping" }
  | { kind: "starting" };

const POWER_STOP_TIMEOUT_MS = 60_000;

const POWER_START_TIMEOUT_MS = 3 * 60_000;

export function conductorPowerView(
  conductor: ConductorState | null,
  pending: ConductorPowerPending | null,
  now: Date,
): ConductorPowerView {
  if (pending) return { kind: pending.action === "stop" ? "stopping" : "starting" };
  if (conductor?.stopped_by_human_at) return { kind: "stopped", at: conductor.stopped_by_human_at };
  if (isConductorStale(conductor, now))
    return { kind: "stale", since: conductor?.heartbeat_at ?? null };
  return { kind: "running" };
}

/** 押した後の待ちが終わったか。終わっていなければ null、終わったら失敗の文 (成功なら null) を持つ */
export function settleConductorPower(
  pending: ConductorPowerPending,
  conductor: ConductorState | null,
  events: ConsoleEventItem[],
  now: Date,
): { failure: string | null } | null {
  const at = Date.parse(pending.at);
  const resultType =
    pending.action === "stop" ? "conductor.stop_result" : "conductor.revive_result";
  const result = events.find((e) => e.type === resultType && Date.parse(e.created_at) > at);
  if (result && result.payload?.ok === false) {
    const lines = Array.isArray(result.payload.lines)
      ? result.payload.lines.filter((l): l is string => typeof l === "string")
      : [];
    return { failure: conductorPowerFailureText(pending.action, lines.join("、")) };
  }
  if (pending.action === "stop") {
    if (result) return { failure: null };
    return now.getTime() - at > POWER_STOP_TIMEOUT_MS ? { failure: null } : null;
  }
  const heartbeat = conductor?.heartbeat_at ? Date.parse(conductor.heartbeat_at) : Number.NaN;
  if (Number.isFinite(heartbeat) && heartbeat > at) return { failure: null };
  return now.getTime() - at > POWER_START_TIMEOUT_MS ? { failure: null } : null;
}

/** 頼めなかった理由の 1 行。Hub の error が既に「〜できませんでした」で始まればそのまま使う */
export function conductorPowerFailureText(action: ConductorPowerAction, reason: string): string {
  const label = action === "stop" ? "終了できませんでした" : "起動できませんでした";
  const head = reason.startsWith(label) ? reason : reason ? `${label}（${reason}）` : label;
  return `${head}。もう一度押してください`;
}
