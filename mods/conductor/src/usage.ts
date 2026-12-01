// Conductor は画面の無い Remote Control で動くため、使用量はステータスラインに頼らず mod が測る
import {
  type PoolUsage,
  type UsageLevel,
  type UsageWindow,
  stopUntilOf,
  usageLevelOf,
  usageWindowText,
} from "@quartetto/core/pure/usage";
import type { Caps } from "./caps.js";
import { runArgvOnHost } from "./host-shell.js";
import { createCurlHubFetch, hubGet, hubPut } from "./hub-client.js";
import { state } from "./state.js";

export const CLAUDE_POOL_ID = "claude-subscription";
/** Claude Code の /usage と同じ、アカウント全体の使用量 (Worker が使った分も入る) */
export const ACCOUNT_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const USAGE_MEASURE_EVERY_MS = 5 * 60_000;
/** 変化が無くても、この間隔で Hub の測った時刻を更新する */
const USAGE_REPORT_EVERY_MS = 15 * 60_000;
const WINDOW_KINDS = ["five_hour", "seven_day"];

/** $.session.usage() の rateLimits の1件 */
export interface SessionRateLimit {
  kind: string;
  percentUsed: number;
  resetsAt?: string;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** /api/oauth/usage の応答から 5時間と1週間の窓を取り出す */
export function parseAccountUsage(body: unknown): UsageWindow[] {
  const out: UsageWindow[] = [];
  if (typeof body !== "object" || body === null) return out;
  for (const kind of WINDOW_KINDS) {
    const w = (body as Record<string, unknown>)[kind] as
      | { utilization?: unknown; resets_at?: unknown }
      | null
      | undefined;
    if (!w || typeof w.utilization !== "number") continue;
    out.push({ kind, percent_used: w.utilization, resets_at: isoOrNull(w.resets_at) });
  }
  return out;
}

export function fromSessionRateLimits(raw: readonly SessionRateLimit[]): UsageWindow[] {
  return raw
    .filter((r) => WINDOW_KINDS.includes(r.kind))
    .map((r) => ({ kind: r.kind, percent_used: r.percentUsed, resets_at: isoOrNull(r.resetsAt) }));
}

/** Claude Code がキーチェーンに置く OAuth のトークン。値は呼び出し元へ返すだけで記録しない */
async function readOauthToken(caps: Caps): Promise<string | null> {
  const r = await caps
    .processRun(["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"])
    .catch(() => null);
  if (!r || r.exitCode !== 0) return null;
  try {
    const token = (JSON.parse(r.stdout) as { claudeAiOauth?: { accessToken?: unknown } })
      .claudeAiOauth?.accessToken;
    return typeof token === "string" && token ? token : null;
  } catch {
    return null;
  }
}

/** アカウント全体の使用量。読めなければ、このセッションの最後の応答が伝えた窓で代える */
export async function measureWindows(caps: Caps): Promise<UsageWindow[]> {
  const fetch = createCurlHubFetch(caps.processRun, () => readOauthToken(caps));
  const res = await fetch(ACCOUNT_USAGE_URL, {
    method: "GET",
    headers: { "anthropic-beta": "oauth-2025-04-20" },
  }).catch(() => null);
  if (res?.ok) {
    try {
      const windows = parseAccountUsage(JSON.parse(res.text));
      if (windows.length > 0) return windows;
    } catch {
      // 代わりの値へ落とす
    }
  }
  const raw = caps.sessionRateLimits ? await caps.sessionRateLimits().catch(() => []) : [];
  return fromSessionRateLimits(raw);
}

function windowsText(windows: readonly UsageWindow[], now: Date): string {
  return windows.map((w) => usageWindowText(w, now)).join("・");
}

const LEVEL_RANK: Record<UsageLevel, number> = { ok: 0, save: 1, stop: 2 };

/** 水準が変わったときに Conductor へ伝える文 */
export function levelChangeText(
  prev: UsageLevel,
  next: UsageLevel,
  windows: readonly UsageWindow[],
  pausedUntil: string | null,
  now: Date,
): string {
  const figures = windowsText(windows, now);
  if (next === "stop") {
    return [
      `Claude の使用量が上限の手前です（${figures}）。`,
      pausedUntil
        ? `Hub の契約枠を ${pausedUntil} まで止めたので、新しい Claude の Worker は立ちません。`
        : "",
      "動いている Claude の Worker を安全に止め（未コミットの変更は残し、タスクの data.paused に記録）、続きを Muse に渡してください。自分のターンは最小限にしてください。",
    ].join("");
  }
  if (next === "save") {
    return LEVEL_RANK[prev] > LEVEL_RANK[next]
      ? `Claude の使用量が上限の手前を抜けました（${figures}）。契約枠の止めを外しました。節約は続け、新しい作業は Muse に渡してください。`
      : `Claude の使用量が節約の水準に入りました（${figures}）。新しい作業は Muse に渡し、Claude の Worker は新しく立てないでください。自分のターンも短くしてください。`;
  }
  return `Claude の使用量が戻りました（${figures}）。Muse に回した作業や止めた Worker を、必要なら Claude の Worker に戻せます。`;
}

function windowsMoved(a: readonly UsageWindow[], b: readonly UsageWindow[]): boolean {
  if (a.length !== b.length) return true;
  return a.some((w, i) => {
    const o = b[i];
    return (
      !o ||
      o.kind !== w.kind ||
      o.resets_at !== w.resets_at ||
      Math.floor(o.percent_used) !== Math.floor(w.percent_used)
    );
  });
}

export interface UsageTickResult {
  /** 水準が変わったときの、Conductor へ伝える文と起こす鍵 */
  wake: { reason: string; key: string } | null;
  reported: boolean;
}

/**
 * 使用量を測り、Hub の pool に書く。止める水準では pool を戻る時刻まで止め、抜けたら外す。
 * 前回の水準は Hub に残るので、起動し直しても同じ水準で二度起こさない
 */
export async function usageTick(
  caps: Caps,
  hubUrl: string,
  now: Date = new Date(),
  measure: (caps: Caps) => Promise<UsageWindow[]> = measureWindows,
): Promise<UsageTickResult> {
  const result: UsageTickResult = { wake: null, reported: false };
  if (state.usageMeasuredAt && now.getTime() - state.usageMeasuredAt < USAGE_MEASURE_EVERY_MS) {
    return result;
  }
  state.usageMeasuredAt = now.getTime();
  const executors = (await hubGet(caps.fetch, hubUrl, "/v1/executors").catch(() => null)) as {
    items?: { id: string; pool_id?: string | null }[];
  } | null;
  if (executors?.items) {
    state.claudeExecutorIds = executors.items
      .filter((e) => e.pool_id === CLAUDE_POOL_ID)
      .map((e) => e.id);
  }
  const windows = await measure(caps);
  if (windows.length === 0) return result;
  if (!state.usageLoaded) {
    const pools = (await hubGet(caps.fetch, hubUrl, "/v1/pools").catch(() => null)) as {
      items?: { id: string; usage?: PoolUsage | null }[];
    } | null;
    if (!pools) return result;
    state.usage = pools.items?.find((p) => p.id === CLAUDE_POOL_ID)?.usage ?? null;
    state.usageLoaded = true;
  }
  const prev = state.usage;
  const prevLevel = prev?.level ?? "ok";
  const level = usageLevelOf(windows);
  const body: Record<string, unknown> = {};
  let pausedByUsage = prev?.paused_by_usage === true;
  let pausedUntil: string | null = null;
  if (level === "stop") {
    pausedUntil = stopUntilOf(windows);
    if (pausedUntil) {
      body.paused_until = pausedUntil;
      pausedByUsage = true;
    }
  } else if (pausedByUsage) {
    body.paused_until = null;
    pausedByUsage = false;
  }
  const usage: PoolUsage = {
    windows,
    level,
    measured_at: now.toISOString(),
    ...(pausedByUsage ? { paused_by_usage: true } : {}),
  };
  const changed =
    !prev ||
    level !== prevLevel ||
    windowsMoved(prev.windows, windows) ||
    "paused_until" in body ||
    now.getTime() - (state.usageReportedAt ?? 0) >= USAGE_REPORT_EVERY_MS;
  if (changed) {
    const put = await hubPut(caps.fetch, hubUrl, `/v1/pools/${CLAUDE_POOL_ID}`, {
      ...body,
      usage,
    }).catch(() => null);
    // Hub に書けなければ水準も前のままにし、次の回でやり直す
    if (!put) return result;
    state.usageReportedAt = now.getTime();
    result.reported = true;
  }
  state.usage = usage;
  if (level !== prevLevel) {
    const driving = windows.map((w) => w.resets_at ?? "").join(",");
    result.wake = {
      reason: levelChangeText(prevLevel, level, windows, pausedUntil, now),
      key: `usage:${level}:${driving}`,
    };
  }
  return result;
}

/** 通知のブリーフの1行 */
export function usageBriefLine(now: Date): string | null {
  const usage = state.usage;
  if (!usage || usage.windows.length === 0) return null;
  const tag =
    usage.level === "stop"
      ? "（上限の手前：Claude の Worker は止める）"
      : usage.level === "save"
        ? "（節約中：新しい作業は Muse へ）"
        : "";
  return `- Claude の使用量：${windowsText(usage.windows, now)}${tag}`;
}

export const MUSE_POOL_ID = "muse-subscription";
/** Muse の使用量は画面から読むため少し間隔を空ける (測るたびにブラウザが開く) */
export const MUSE_USAGE_MEASURE_EVERY_MS = 15 * 60_000;
const MUSE_USAGE_TIMEOUT_MS = 120_000;

/** qt-muse usage の出力 (JSON 1行) から窓を取り出す */
export function parseQtMuseUsage(stdout: string): UsageWindow[] {
  const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  try {
    const out = JSON.parse(line) as { windows?: unknown };
    if (!Array.isArray(out.windows)) return [];
    const windows: UsageWindow[] = [];
    for (const w of out.windows as Record<string, unknown>[]) {
      if (typeof w?.kind !== "string" || typeof w?.percent_used !== "number") continue;
      windows.push({
        kind: w.kind,
        percent_used: w.percent_used,
        resets_at: typeof w.resets_at === "string" ? w.resets_at : null,
        ...(typeof w.remaining === "string" ? { remaining: w.remaining } : {}),
      });
    }
    return windows;
  } catch {
    return [];
  }
}

/** qt-muse usage をホストで実行して窓を得る */
async function measureMuseWindows(caps: Caps, host: string): Promise<UsageWindow[]> {
  const { result } = await runArgvOnHost(caps, host, ["qt-muse", "usage"], MUSE_USAGE_TIMEOUT_MS);
  if (result.exitCode !== 0) return [];
  return parseQtMuseUsage(result.stdout);
}

export interface MuseUsageTickResult {
  reported: boolean;
}

/**
 * Muse の使用量を測り、Hub の muse pool に書く。Claude と違い、止める・起こすはしない (報告のみ)。
 * 測る場所は muse executor のホスト (qt-muse が居る Mac)。アカウント全体で共通の枠なので1台で足りる
 */
export async function museUsageTick(
  caps: Caps,
  hubUrl: string,
  now: Date = new Date(),
  measure: (caps: Caps, host: string) => Promise<UsageWindow[]> = measureMuseWindows,
): Promise<MuseUsageTickResult> {
  const result: MuseUsageTickResult = { reported: false };
  if (
    state.museUsageMeasuredAt &&
    now.getTime() - state.museUsageMeasuredAt < MUSE_USAGE_MEASURE_EVERY_MS
  ) {
    return result;
  }
  state.museUsageMeasuredAt = now.getTime();
  const executors = (await hubGet(caps.fetch, hubUrl, "/v1/executors").catch(() => null)) as {
    items?: { kind?: string; config?: { ssh_host?: unknown } }[];
  } | null;
  const muse = executors?.items?.find((e) => e.kind === "muse");
  if (!muse) return result;
  const host =
    typeof muse.config?.ssh_host === "string" && muse.config.ssh_host ? muse.config.ssh_host : "mac01";
  const windows = await measure(caps, host).catch(() => [] as UsageWindow[]);
  if (windows.length === 0) return result;
  if (!state.museUsageLoaded) {
    const pools = (await hubGet(caps.fetch, hubUrl, "/v1/pools").catch(() => null)) as {
      items?: { id: string; usage?: PoolUsage | null }[];
    } | null;
    if (!pools) return result;
    state.museUsage = pools.items?.find((p) => p.id === MUSE_POOL_ID)?.usage ?? null;
    state.museUsageLoaded = true;
  }
  const prev = state.museUsage;
  const usage: PoolUsage = {
    windows,
    level: usageLevelOf(windows),
    measured_at: now.toISOString(),
  };
  const changed =
    !prev ||
    usage.level !== prev.level ||
    windowsMoved(prev.windows, windows) ||
    now.getTime() - (state.museUsageReportedAt ?? 0) >= USAGE_REPORT_EVERY_MS;
  if (changed) {
    const put = await hubPut(caps.fetch, hubUrl, `/v1/pools/${MUSE_POOL_ID}`, {
      description: "Muse の契約枠",
      usage,
    }).catch(() => null);
    if (!put) return result;
    state.museUsageReportedAt = now.getTime();
    result.reported = true;
  }
  state.museUsage = usage;
  return result;
}

/** 通知のブリーフの Muse の使用量の1行 */
export function museUsageBriefLine(now: Date): string | null {
  const usage = state.museUsage;
  if (!usage || usage.windows.length === 0) return null;
  const tag = usage.level === "stop" ? "（週間の上限に到達）" : "";
  return `- Muse の使用量：${windowsText(usage.windows, now)}${tag}`;
}
