// 画面に出す判定。描画と分けて、値の読み方をここだけで決める
import { agentPoolId, usesApiProvider } from "@quartetto/core/pure/agent-catalog";
import type {
  ConsoleAgentItem,
  ConsoleMachine,
  ConsolePoolItem,
  ConsoleStatus,
  PlatformDay,
} from "@quartetto/core/pure/console";
import { type Tone, machineView } from "@quartetto/core/pure/machine";
import {
  USAGE_REPORT_EVERY_MS,
  type UsageFailure,
  type UsageWindow,
  usageAvailability,
  usagePercentOf,
  windowLevelOf,
} from "@quartetto/core/pure/usage";
import { formatHm, formatWhen, gbText } from "./format.js";

export const machinesOf = (status: ConsoleStatus) =>
  status.machines.filter((m) => m.start === "relay");

/** つながっていない・Runner が動いていないときの言い方。問題が無ければ null */
export function connectionProblem(m: ConsoleMachine): string | null {
  if (!m.enabled) return null;
  if (m.connected === false) return "切断";
  switch (m.runner?.state) {
    case "offline":
      return "Runner の応答なし";
    case "blocked":
      return "作業フォルダを開けません";
    case "revoked":
      return "鍵が失効";
    case "pending":
      return "実行の許可待ち";
    case "disabled":
      return "実行がオフ";
    case "uninstalled":
      return "Runner が未導入";
    default:
      return null;
  }
}

export function machineState(m: ConsoleMachine): { label: string; tone: Tone | "off" } {
  if (!m.enabled) return { label: "受けない設定", tone: "off" };
  const problem = connectionProblem(m);
  if (problem) return { label: problem, tone: "bad" };
  return m.runner?.state === "checking"
    ? { label: "確認中", tone: "off" }
    : { label: "接続中", tone: "ok" };
}

const failureLabels = {
  timeout: "測定がタイムアウト",
  unauthenticated: "ログインが必要です",
  command_failed: "測定に失敗",
  configuration: "測定の設定に不備",
  invalid_response: "測定の応答を読めません",
  unavailable: "測定に失敗",
} satisfies Record<UsageFailure, string>;

export interface QuotaCell {
  remaining: number;
  note: string;
  tone: Tone;
}

export interface QuotaRow {
  agent: ConsoleAgentItem;
  /** 使った分だけ払う契約。残りの割合は無い */
  metered: boolean;
  fiveHour: QuotaCell | null;
  week: QuotaCell | null;
  extra: QuotaCell | null;
  state: { text: string; tone: Tone | "off" };
  measuredAt: string | null;
}

function cell(w: UsageWindow | undefined, now: Date): QuotaCell | null {
  if (!w) return null;
  const level = windowLevelOf(w);
  return {
    remaining: Math.round(100 - usagePercentOf(w)),
    note: w.remaining?.replace(/^残り\s*/, "") ?? (w.resets_at ? formatWhen(w.resets_at, now) : ""),
    tone: level === "stop" ? "bad" : level === "save" ? "warn" : "ok",
  };
}

/** 5 時間と 7 日のほかの長さの枠は、短い方と長い方の近い列に入れる */
function windowFor(windows: UsageWindow[], long: boolean) {
  const kind = long ? "seven_day" : "five_hour";
  return (
    windows.find((w) => w.kind === kind) ??
    windows.find((w) => {
      const minutes = Number(/^minutes_(\d+)$/.exec(w.kind)?.[1] ?? Number.NaN);
      return Number.isFinite(minutes) && minutes >= 1440 === long;
    }) ??
    (long ? windows.find((w) => w.kind === "spend_limit") : undefined)
  );
}

const later = (at: string | null | undefined, now: Date) => !!at && Date.parse(at) > +now;

function quotaState(
  agent: ConsoleAgentItem,
  pool: ConsolePoolItem | undefined,
  cells: (QuotaCell | null)[],
  now: Date,
): QuotaRow["state"] {
  if (!agent.enabled) return { text: "使わない設定", tone: "off" };
  if (!pool) return { text: "使えます", tone: "ok" };
  if (later(pool.manual_paused_until, now))
    return {
      text: `停止中・${formatWhen(pool.manual_paused_until as string, now)} まで`,
      tone: "warn",
    };
  if (pool.usage_failed_at && pool.usage_failure)
    return { text: failureLabels[pool.usage_failure], tone: "bad" };
  const { usage } = pool;
  if (!usage) return { text: "使えます", tone: "ok" };
  const available = usageAvailability(usage, +now);
  if (available === "exhausted" || later(pool.usage_paused_until, now))
    return { text: "使えません", tone: "bad" };
  if (+now - Date.parse(usage.measured_at) >= 2 * USAGE_REPORT_EVERY_MS)
    return { text: `${formatWhen(usage.measured_at, now)} から測れていません`, tone: "warn" };
  if (available === "extra") return { text: "追加の枠で使えます", tone: "warn" };
  // 7 日の枠が残っている間は、追加の枠が尽きても困らない
  const active = cells[1] && cells[1].tone === "ok" ? cells.slice(0, 2) : cells;
  return active.some((c) => c && c.tone !== "ok")
    ? { text: "残りわずか", tone: "warn" }
    : { text: "使えます", tone: "ok" };
}

/** 優先して使うものを先頭に、残りは優先順位の順で並べる */
export const agentsInOrder = <A extends ConsoleAgentItem>(agents: A[]): A[] =>
  [...agents].sort(
    (a, b) =>
      Number(b.is_primary ?? false) - Number(a.is_primary ?? false) ||
      a.sort_order - b.sort_order ||
      a.id.localeCompare(b.id),
  );

export function quotaRows(status: ConsoleStatus, now: Date): QuotaRow[] {
  return agentsInOrder(status.agents).map((agent) => {
    const metered = usesApiProvider(agent.kind);
    const pool = metered ? undefined : status.pools.find((p) => p.id === agentPoolId(agent));
    const windows = pool?.usage?.windows ?? [];
    const fiveHour = cell(windowFor(windows, false), now);
    const week = cell(windowFor(windows, true), now);
    const extra = cell(
      windows.find((w) => w.kind === "extra_tokens"),
      now,
    );
    return {
      agent,
      metered,
      fiveHour,
      week,
      extra,
      state: quotaState(agent, pool, [fiveHour, week, extra], now),
      measuredAt: pool?.usage?.measured_at ?? null,
    };
  });
}

/** Cloudflare の無料枠 (1日あたり)。UTC の 0 時に戻る */
export const FREE_TIER = {
  requests: { label: "通信", limit: 100_000 },
  rows_read: { label: "読み取り", limit: 5_000_000 },
  rows_written: { label: "書き込み", limit: 100_000 },
} as const;
export type PlatformKey = keyof typeof FREE_TIER;
const PLATFORM_KEYS = Object.keys(FREE_TIER) as PlatformKey[];

export const utcDate = (at: Date) => at.toISOString().slice(0, 10);

export function platformToday(days: PlatformDay[], now: Date) {
  const today = days.find((d) => d.date === utcDate(now));
  return PLATFORM_KEYS.map((key) => ({
    key,
    label: FREE_TIER[key].label,
    percent: Math.round(((today?.[key] ?? 0) / FREE_TIER[key].limit) * 100),
  })).sort((a, b) => b.percent - a.percent);
}

export interface Check {
  id: "hub" | "runners" | "muse" | "github" | "platform" | "monitor";
  label: string;
  text: string;
  tone: Tone | "off";
}

function runnersCheck(machines: ConsoleMachine[]): Check {
  const base = { id: "runners", label: "中継と Runner" } as const;
  const active = machines.filter((m) => m.enabled);
  if (!active.length) return { ...base, text: "マシンがありません", tone: "off" };
  const bad = active.flatMap((m) => {
    const problem = connectionProblem(m);
    return problem ? [`${m.name} ${problem}`] : [];
  });
  return bad.length
    ? { ...base, text: bad.join("、"), tone: "bad" }
    : {
        ...base,
        text: active.length === 1 ? "接続" : `${active.length} 台とも接続`,
        tone: "ok",
      };
}

/** Muse だけは画面から操作するので、ログインが切れると依頼を送れない */
function museCheck(status: ConsoleStatus, now: Date): Check | null {
  const agent = status.agents.find((a) => a.kind === "muse" && a.enabled);
  if (!agent) return null;
  const base = { id: "muse", label: "Muse のブラウザ" } as const;
  const host = status.machines.find((m) => m.id === agent.config?.control_host);
  const pool = status.pools.find((p) => p.id === agentPoolId(agent));
  if (host && connectionProblem(host))
    return { ...base, text: `${host.name} につながりません`, tone: "bad" };
  if (pool?.usage_failed_at && pool.usage_failure)
    return {
      ...base,
      text: failureLabels[pool.usage_failure],
      tone: pool.usage_failure === "unauthenticated" ? "bad" : "warn",
    };
  if (!pool?.usage) return { ...base, text: "まだ測っていません", tone: "off" };
  if (+now - Date.parse(pool.usage.measured_at) >= 2 * USAGE_REPORT_EVERY_MS)
    return {
      ...base,
      text: `${formatWhen(pool.usage.measured_at, now)} から応答なし`,
      tone: "warn",
    };
  return { ...base, text: host ? `ログイン済み・${host.name}` : "ログイン済み", tone: "ok" };
}

export function healthChecks(status: ConsoleStatus, now: Date): Check[] {
  const { service } = status;
  const muse = museCheck(status, now);
  const top = service.platform ? platformToday(service.platform.days, now)[0] : undefined;
  return [
    { id: "hub", label: "Hub", text: "応答あり", tone: "ok" },
    runnersCheck(machinesOf(status)),
    ...(muse ? [muse] : []),
    {
      id: "github",
      label: "GitHub の通知",
      text: service.last_github_at
        ? `${formatWhen(service.last_github_at, now)} に受信`
        : "まだ届いていません",
      tone: service.last_github_at ? "ok" : "off",
    },
    {
      id: "platform",
      label: "今日の無料枠",
      text: top ? `${top.label} ${top.percent}%` : "測っていません",
      tone: !top ? "off" : top.percent >= 100 ? "bad" : top.percent >= 70 ? "warn" : "ok",
    },
  ];
}

/** 概況の数字に数える、手を打った方がよいこと。AI の残りが少ないのは故障ではないので数えない */
export function alertsOf(status: ConsoleStatus, now: Date): string[] {
  const alerts: string[] = [];
  for (const m of machinesOf(status)) {
    if (!m.enabled || !m.report) continue;
    const v = machineView(m.report);
    if (v.memory === "bad") alerts.push(`${m.name} のメモリがあふれています`);
    if (v.disk === "bad")
      alerts.push(`${m.name} のディスクの空きが ${gbText(m.report.disk?.free_mb ?? 0)} GB です`);
  }
  for (const check of healthChecks(status, now))
    if (check.tone === "bad" || check.tone === "warn") alerts.push(`${check.label}：${check.text}`);
  const measured = status.agents.some((a) => a.enabled && !usesApiProvider(a.kind));
  if (measured && !status.service.monitor) alerts.push("AI の残りを測る Monitor が止まっています");
  return alerts;
}

/** 理由の符号を、利用者に向けた言葉にする。知らない理由は「そのほか」にまとめる */
const REFUSALS: Record<string, string> = {
  unity_slots_full: "マシンの Unity がいっぱい",
  muse_not_sent: "Muse に送れなかった",
  start_failed: "起動に失敗",
  stopped: "始まる前に止めた",
};
const memoryFull = /_slots_full$/;

export function refusalRows(reasons: { reason: string; count: number }[]) {
  const rows = new Map<string, number>();
  for (const { reason, count } of reasons) {
    const label =
      REFUSALS[reason] ?? (memoryFull.test(reason) ? "マシンの空きが足りない" : "そのほか");
    rows.set(label, (rows.get(label) ?? 0) + count);
  }
  return [...rows]
    .map(([label, count]) => ({ label, count }))
    .sort(
      (a, b) =>
        Number(a.label === "そのほか") - Number(b.label === "そのほか") || b.count - a.count,
    );
}

export const updatedText = (at: Date | undefined) =>
  at ? `${formatHm(at.toISOString())} 更新` : null;
