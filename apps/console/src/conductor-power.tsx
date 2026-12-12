import {
  type ConductorState,
  type ConsoleSnapshot,
  conductorUsageLimitUntil,
} from "@quartetto/core/pure/console";
import { LoaderCircle, Play, Power } from "lucide-react";
import { type ConductorPowerAction, type ConductorPowerView, formatHm } from "./view.js";

export function ConductorChip({
  snapshot,
  now,
  power,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  power: ConductorPowerView;
}) {
  const conductor = snapshot.conductor ?? null;
  if (!conductor) return null;
  if (power.kind === "stopping" || power.kind === "starting") {
    return (
      <span className="chip chip-gray">
        <LoaderCircle size={14} className="spin" />
        {power.kind === "stopping" ? "終了しています" : "起動しています"}
      </span>
    );
  }
  if (power.kind === "stopped") {
    return (
      <span className="chip chip-gray">
        <span className="dot" style={{ background: "var(--faint)" }} />
        {`終了中 · ${formatHm(power.at)} にあなたが終了`}
      </span>
    );
  }
  const limitUntil = conductorUsageLimitUntil(conductor, now);
  if (limitUntil) {
    return (
      <span className="chip chip-amber">
        <span className="dot" />
        {`上限で止まっている（${formatHm(limitUntil)} まで）`}
      </span>
    );
  }
  if (power.kind === "stale") {
    return (
      <span className="chip chip-red">
        <span className="dot" />
        止まっている
        {power.since ? ` · ${formatHm(power.since)} から` : ""}
      </span>
    );
  }
  if (conductor.state === "working") {
    return (
      <span className="chip chip-green">
        <span className="dot" />
        作業中
        {conductor.turn_started_at ? ` · ${formatHm(conductor.turn_started_at)} から` : ""}
      </span>
    );
  }
  return (
    <span className="chip chip-gray">
      <span className="dot" />
      待機中
      {conductor.turn_completed_at ? ` · 最後の返事 ${formatHm(conductor.turn_completed_at)}` : ""}
    </span>
  );
}

/** 見出し行の起動・終了のボタン (ConductorPower.dc.html)。phone はスマホの見出しの 44px のアイコンボタン */
export function ConductorPowerButton({
  power,
  phone,
  onPower,
}: {
  power: ConductorPowerView;
  phone: boolean;
  onPower?: (action: ConductorPowerAction) => void;
}) {
  const busy = power.kind === "stopping" || power.kind === "starting";
  const start = power.kind !== "running" && power.kind !== "stopping";
  const label =
    power.kind === "stopping"
      ? "終了しています"
      : power.kind === "starting"
        ? "起動しています"
        : start
          ? "起動"
          : "終了";
  const icon = busy ? (
    <LoaderCircle size={14} strokeWidth={2.4} className="spin" />
  ) : start ? (
    <Play size={16} strokeWidth={2} />
  ) : (
    <Power size={16} strokeWidth={2} />
  );
  const tone = start ? " is-start" : "";
  const onClick = busy ? undefined : () => onPower?.(start ? "start" : "stop");
  if (phone) {
    return (
      <button
        type="button"
        className={`icon-button power-icon${tone}`}
        aria-label={busy ? label : `Conductor を${label}`}
        aria-disabled={busy || undefined}
        onClick={onClick}
      >
        <span className="power-icon-face">{icon}</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className={`power-button${tone}`}
      aria-disabled={busy || undefined}
      onClick={onClick}
    >
      {icon}
      {label}
    </button>
  );
}

export function powerStatusDot(
  power: ConductorPowerView,
  conductor: ConductorState,
  now: Date,
): string {
  if (power.kind === "stopped") return "var(--faint)";
  if (conductorUsageLimitUntil(conductor, now)) return "var(--amber)";
  if (power.kind === "stale") return "var(--red)";
  return conductor.state === "working" ? "var(--green)" : "var(--faint)";
}
