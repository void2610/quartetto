import {
  type ConsoleRefusals,
  type ConsoleStatus,
  type PlatformDay,
  routeHash,
} from "@quartetto/core/pure/console";
import { GitPullRequest, type LucideIcon, MessageCircle, Radio, RefreshCw } from "lucide-react";
import * as React from "react";
import {
  formatDateTime,
  formatHm,
  formatWhen,
  projectDisplayName,
  tenThousands,
} from "./format.js";
import { MachineIcon } from "./machines.js";
import { type AnyTone, Bar, Card, ToneIcon } from "./parts.js";
import { apiFetch } from "./session.js";
import {
  FREE_TIER,
  type PlatformKey,
  healthChecks,
  machineState,
  machinesOf,
  refusalRows,
  utcDate,
} from "./status-view.js";

/** 概況に出す、Quartetto が動いているかの帯 */
export function HealthCard({ status, now }: { status: ConsoleStatus; now: Date }) {
  return (
    <Card title="Quartetto" right={<a href={routeHash({ kind: "quartetto" })}>開く</a>}>
      <div className="strip">
        {healthChecks(status, now).map((check) => (
          <div key={check.id} data-check={check.id}>
            <ToneIcon tone={check.tone} />
            <span>{check.label}</span>
            <small>{check.text}</small>
          </div>
        ))}
      </div>
    </Card>
  );
}

function Node({
  icon,
  name,
  text,
  tone,
}: { icon: React.ReactNode; name: string; text: string; tone: AnyTone }) {
  return (
    <div className="node">
      {icon}
      <span>
        <b>{name}</b>
        <small>{text}</small>
      </span>
      <ToneIcon tone={tone} />
    </div>
  );
}
const NodeIcon = ({ icon: Icon }: { icon: LucideIcon }) => (
  <span className="tile" aria-hidden="true">
    <Icon size={16} />
  </span>
);

/** 依頼が Hub を通ってマシンへ届くまでの道筋 */
function Chain({ status, now }: { status: ConsoleStatus; now: Date }) {
  const { service } = status;
  const at = (iso: string | null, what: string) =>
    iso ? `最終${what} ${formatWhen(iso, now)}` : `${what}なし`;
  const checks = new Map(healthChecks(status, now).map((c) => [c.id, c]));
  const muse = checks.get("muse");
  const control = status.agents.find((a) => a.kind === "muse" && a.enabled)?.config?.control_host;
  return (
    <Card title="接続状況">
      <div className="chain">
        <div className="chain-group">
          <Node
            icon={<NodeIcon icon={MessageCircle} />}
            name="Duet・Dot・Muse"
            text={at(service.last_request_at, "依頼")}
            tone={service.last_request_at ? "ok" : "off"}
          />
          <Node
            icon={<NodeIcon icon={GitPullRequest} />}
            name="GitHub"
            text={at(service.last_github_at, "受信")}
            tone={service.last_github_at ? "ok" : "off"}
          />
        </div>
        <span className="chain-link" aria-hidden="true" />
        <div className="chain-group">
          <Node
            icon={<NodeIcon icon={Radio} />}
            name="Hub"
            text={`応答あり・${service.version.slice(0, 7)}`}
            tone="ok"
          />
        </div>
        <span className="chain-link" aria-hidden="true" />
        <div className="chain-group">
          {machinesOf(status).map((m) => {
            const state = machineState(m);
            const runner = m.runner?.checked_at
              ? `Runner ${formatWhen(m.runner.checked_at, now)}`
              : "Runner の報告なし";
            const extra =
              muse && m.id === control ? `Muse のブラウザ ${muse.text.split("・")[0]}` : null;
            const shown = state.tone === "ok" ? runner : `${state.label}・${runner}`;
            const tone =
              state.tone === "ok" && extra && muse && muse.tone !== "off" ? muse.tone : state.tone;
            return (
              <Node
                key={m.id}
                icon={<MachineIcon machine={m} />}
                name={m.name}
                text={[shown, extra].filter(Boolean).join("・")}
                tone={tone}
              />
            );
          })}
        </div>
      </div>
    </Card>
  );
}

const USAGE = {
  requests: { title: "Hub リクエスト数", limit: "10 万回" },
  rows_read: { title: "データベースの読み取り", limit: "500 万行" },
  rows_written: { title: "データベースへの書き込み", limit: "10 万行" },
} satisfies Record<PlatformKey, { title: string; limit: string }>;

function lastDays(days: PlatformDay[], now: Date, count = 7) {
  const byDate = new Map(days.map((d) => [d.date, d]));
  return Array.from({ length: count }, (_, i) => {
    const date = utcDate(new Date(+now - (count - 1 - i) * 86_400_000));
    return { date, day: byDate.get(date), today: i === count - 1 };
  });
}

/** 1日ごとの使用量。点線が無料枠で、超えた日は赤くする */
function UsageCard({
  keyName,
  days,
  now,
}: { keyName: PlatformKey; days: PlatformDay[]; now: Date }) {
  const { title, limit: limitText } = USAGE[keyName];
  const { limit } = FREE_TIER[keyName];
  const rows = lastDays(days, now);
  const top = Math.max(limit * 1.1, ...rows.map((r) => r.day?.[keyName] ?? 0));
  return (
    <Card title={title} note={`無料枠は 1 日 ${limitText}`}>
      <ol className="bars" style={{ "--limit": limit / top } as React.CSSProperties}>
        {rows.map(({ date, day, today }) => {
          const value = day?.[keyName] ?? 0;
          const [, month, dayOfMonth] = date.split("-").map(Number);
          return (
            <li key={date} data-over={value > limit || undefined}>
              <span>{day ? tenThousands(value) : ""}</span>
              <i style={{ "--value": value / top } as React.CSSProperties} />
              <small>
                {today
                  ? "今日"
                  : dayOfMonth === 1 || date === rows[0]?.date
                    ? `${month}/${dayOfMonth}`
                    : dayOfMonth}
              </small>
            </li>
          );
        })}
      </ol>
      <p className="hint bars-note">単位: 万・毎日 {formatHm(resetAt(now))} にリセット</p>
    </Card>
  );
}

const resetAt = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

function Refusals() {
  const [data, setData] = React.useState<ConsoleRefusals | "error" | null>(null);
  const load = React.useCallback(async () => {
    setData(null);
    try {
      const res = await apiFetch("/api/refusals");
      if (!res.ok) throw new Error();
      setData((await res.json()) as ConsoleRefusals);
    } catch {
      setData("error");
    }
  }, []);
  React.useEffect(() => void load(), [load]);
  const rows = data && data !== "error" ? refusalRows(data.reasons) : [];
  const total = rows.reduce((sum, r) => sum + r.count, 0);
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <Card
      title="実行されなかった依頼"
      note={
        data && data !== "error" ? `直近 7 日間・${data.requests} 件中 ${total} 件` : "直近 7 日間"
      }
    >
      {data === "error" ? (
        <div className="rd-empty" role="alert">
          読み込めませんでした
          <button
            type="button"
            className="icon-button"
            aria-label="再読み込み"
            onClick={() => void load()}
          >
            <RefreshCw size={16} />
          </button>
        </div>
      ) : !data ? (
        <output className="rd-empty">読み込み中…</output>
      ) : !rows.length ? (
        <p className="rd-empty">実行されなかった依頼はありません</p>
      ) : (
        <div className="card-body">
          {rows.map((r) => (
            <div className="refusal" key={r.label}>
              <span>{r.label}</span>
              <Bar percent={(r.count / max) * 100} />
              <b>{r.count} 件</b>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function Others({ status, now }: { status: ConsoleStatus; now: Date }) {
  const { service } = status;
  const missing = machinesOf(status).filter((m) => m.enabled && m.missing_projects.length);
  const names = (ids: string[]) =>
    ids
      .map((id) => {
        const project = status.projects.find((p) => p.id === id);
        return project ? projectDisplayName(project) : id;
      })
      .join("・");
  return (
    <Card title="その他">
      <ul className="facts">
        <li>
          <ToneIcon tone={service.monitor ? "ok" : "bad"} />
          <span>AI の利用枠の取得</span>
          <em>{service.monitor ? "稼働中" : "Monitor 停止中"}</em>
        </li>
        <li>
          <ToneIcon tone={service.platform ? "ok" : "off"} />
          <span>無料枠の取得</span>
          <em>{service.platform ? formatDateTime(service.platform.measured_at) : "未取得"}</em>
        </li>
        <li>
          <ToneIcon tone={missing.length ? "warn" : "ok"} />
          <span>作業フォルダ</span>
          <em>
            {missing.length
              ? missing
                  .map((m) => `${m.name} にフォルダなし：${names(m.missing_projects)}`)
                  .join("、")
              : "すべて利用可能"}
          </em>
        </li>
      </ul>
    </Card>
  );
}

export function QuartettoPage({ status, now }: { status: ConsoleStatus; now: Date }) {
  const { platform } = status.service;
  return (
    <div className="stack">
      <Chain status={status} now={now} />
      {platform ? (
        <div className="thirds">
          {(Object.keys(USAGE) as PlatformKey[]).map((key) => (
            <UsageCard key={key} keyName={key} days={platform.days} now={now} />
          ))}
        </div>
      ) : null}
      <div className="halves">
        <Refusals />
        <Others status={status} now={now} />
      </div>
    </div>
  );
}
