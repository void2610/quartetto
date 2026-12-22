import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import {
  type PoolUsage,
  resetsInCompact,
  usagePercentOf,
  usageWindowLabel,
  windowLevelOf,
} from "@quartetto/core/pure/usage";
import { poolStatus, poolStatusChip } from "./resource-status.js";
import { formatHm, formatJst } from "./view.js";

export function PoolHeader({
  pool,
  now,
}: {
  pool: ConsoleSnapshot["pools"][number];
  now: Date;
}) {
  const status = poolStatus(pool, now);
  const { paused, pauses, warning, failure } = status;
  const detail = paused && warning ? (failure ? `${warning}（${failure}）` : warning) : failure;
  const usage = pool.usage;
  const windows = usage?.windows ?? [];
  const last = usage ? `最終取得 ${formatJst(usage.measured_at)}` : "取得履歴なし";
  return (
    <>
      <div className="res-pool-head">
        <span className="res-pool-name">{pool.description || pool.id}</span>
        {poolStatusChip(pool, status)}
        {warning && (
          <span className="res-pool-last">
            {detail && <span>{detail}</span>}
            <span>{last}</span>
          </span>
        )}
      </div>
      {usage && windows.length > 0 && (
        <PoolUsageMeters usage={{ ...usage, windows }} now={now} historical={!!warning} />
      )}
      {paused && (
        <div className="res-pool-note">
          {pauses.map(({ label, until }) => (
            <div key={label}>
              <span>{label}</span>
              <time dateTime={until}>{formatJst(until)} まで</time>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** 契約枠の使用量。窓ごとに割合の帯と、戻る時刻か残量を出す */
function PoolUsageMeters({
  usage,
  historical,
  now,
}: { usage: PoolUsage; historical: boolean; now: Date }) {
  const labelOf = (kind: string): string =>
    kind === "five_hour"
      ? "5 時間"
      : kind === "seven_day"
        ? "7 日"
        : kind === "extra_tokens"
          ? "追加の枠"
          : usageWindowLabel(kind);
  const resetText = (resetsAt: string | null): string | null => {
    if (!resetsAt) return null;
    const t = Date.parse(resetsAt);
    if (!Number.isFinite(t)) return null;
    // 24時間以内に戻る窓は時刻、それより先は日付で出す
    const when =
      t - now.getTime() < 24 * 60 * 60_000
        ? new Intl.DateTimeFormat("ja-JP", {
            timeZone: "Asia/Tokyo",
            hour: "numeric",
            minute: "2-digit",
            hourCycle: "h23",
          }).format(new Date(t))
        : new Intl.DateTimeFormat("ja-JP", {
            timeZone: "Asia/Tokyo",
            month: "numeric",
            day: "numeric",
          }).format(new Date(t));
    return `${when} に戻る`;
  };
  return (
    <div className="res-meters" title={`${formatHm(usage.measured_at)} 時点`}>
      {usage.windows.map((w) => {
        const pct = usagePercentOf(w);
        const label = labelOf(w.kind);
        const note = w.remaining ?? (historical ? null : resetText(w.resets_at));
        return (
          <div key={w.kind} className="res-meter" data-tone={windowLevelOf(w)}>
            <div className="res-meter-row">
              <span>{label}</span>
              <b>{Math.round(pct)}%</b>
            </div>
            <div
              className="pool-usage-bar"
              role="meter"
              aria-label={`${label}の使用率`}
              aria-valuenow={Math.round(pct)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span style={{ width: `${pct}%` }} />
            </div>
            {(!historical || note) && <span className="res-meter-note">{note ?? "\u00a0"}</span>}
          </div>
        );
      })}
    </div>
  );
}

/** 稼働状況の AI の行に添えるゲージ。枠の名前は行の AI の名前で分かるので省く */
export function AgentUsage({ pool, now }: { pool: ConsoleSnapshot["pools"][number]; now: Date }) {
  const { paused, pauses, warning } = poolStatus(pool, now);
  const usage = pool.usage;
  const full = usage?.windows.find((w) => w.kind !== "extra_tokens" && usagePercentOf(w) >= 100);
  const alert = warning
    ? { tone: "amber", text: warning }
    : full
      ? {
          tone: "red",
          text: `上限に到達${full.resets_at ? `。${formatJst(full.resets_at)} に戻る` : ""}`,
        }
      : paused
        ? { tone: "amber", text: `一時停止中。${formatJst(pauses[0]?.until ?? "")} まで` }
        : null;
  return (
    <span className="ov-usage">
      {alert && <span className={`ov-usage-alert is-${alert.tone}`}>{alert.text}</span>}
      {!!usage?.windows.length && (
        <PoolUsageMeters usage={usage} now={now} historical={!!warning || !!full} />
      )}
    </span>
  );
}
