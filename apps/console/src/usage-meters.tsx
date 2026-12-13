import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import {
  type PoolUsage,
  claudePoolUsageOf,
  resetsInCompact,
  sidebarUsageWindows,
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

/** 契約枠の使用量 (Resources.dc.html の値)。窓ごとに割合の帯と、戻る時刻か残量を出す */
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

/**
 * サイドバーの下に出す Claude の使用量 (Main.dc.html の手本)。
 * 値はリソース画面の PoolUsageMeters と同じ pool.usage から、同じ純粋関数で読む。
 * 上が 5時間、下が 1週間。帯と % は使った分で、色は窓ごとの水準 (windowLevelOf) で決める
 */
export function SidebarClaudeUsage({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const usage = claudePoolUsageOf(snapshot.pools ?? []);
  if (!usage) return null;
  const windows = sidebarUsageWindows(usage);
  if (windows.length === 0) return null;
  const rows = windows.map((w) => {
    const used = usagePercentOf(w);
    const pct = Math.round(used);
    const label = usageWindowLabel(w.kind);
    const compact = resetsInCompact(w.resets_at, now);
    return { w, used, pct, label, compact, tone: windowLevelOf(w) };
  });
  const ariaLabel = `Claude の使用量（${rows
    .map((r) => `${r.label} ${r.pct}%${r.compact ? `・${r.compact} 後に戻る` : ""}`)
    .join("、")}）`;
  return (
    <a
      className="sidebar-claude-usage"
      href="#/resources"
      aria-label={ariaLabel}
      data-sidebar-claude-usage
    >
      {rows.map((r) => (
        <span
          key={r.w.kind}
          className="sidebar-claude-row"
          data-tone={r.tone}
          title={
            r.compact
              ? `${r.label}の使用量 ${r.pct}%・${r.compact}後に戻る`
              : `${r.label}の使用量 ${r.pct}%`
          }
        >
          <span
            className="pool-usage-bar"
            role="meter"
            aria-label={`${r.label}の使用量`}
            aria-valuenow={r.pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${r.used}%` }} />
          </span>
          <span className="sidebar-claude-pct">{r.pct}%</span>
          {r.compact ? <span className="sidebar-claude-reset">{r.compact}</span> : null}
        </span>
      ))}
    </a>
  );
}
