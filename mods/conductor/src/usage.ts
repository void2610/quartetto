import { agentDefinition } from "@quartetto/core/pure/agent-catalog";
// Conductor は画面の無い Remote Control で動くため、使用量はステータスラインに頼らず mod が測る
import {
  CLAUDE_USAGE_POOL_ID,
  type PoolUsage,
  type UsageLevel,
  type UsageWindow,
  stopUntilOf,
  usageLevelOf,
  usageLimitUntilOf,
  usageWindowText,
} from "@quartetto/core/pure/usage";
import type { Caps } from "./caps.js";
import { updateConductorState } from "./console-sync.js";
import { runArgvOnHost } from "./host-shell.js";
import { createCurlHubFetch, hubGet, hubPost, hubPut } from "./hub-client.js";
import { fetchUsageGrant } from "./merge-grant.js";
import { state } from "./state.js";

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

const CREDENTIAL_READERS: readonly (readonly string[])[] = [
  ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
  // Linux の Claude Code はキーチェーンが無く、同じ JSON をこのファイルに置く
  ["sh", "-c", 'cat "$HOME/.claude/.credentials.json"'],
];

/** Claude Code が置く OAuth のトークン。値は呼び出し元へ返すだけで記録しない */
export async function readOauthToken(caps: Caps): Promise<string | null> {
  for (const argv of CREDENTIAL_READERS) {
    const r = await caps.processRun([...argv]).catch(() => null);
    if (!r || r.exitCode !== 0) continue;
    try {
      const token = (JSON.parse(r.stdout) as { claudeAiOauth?: { accessToken?: unknown } })
        .claudeAiOauth?.accessToken;
      if (typeof token === "string" && token) return token;
    } catch {
      // 次の置き場を見る
    }
  }
  return null;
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

/** 時刻を HH:MM (日本時間) で出す */
export function formatHmJst(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

/** 使用量が上限 (100%) の間、Console の会話に出す知らせ */
export function usageLimitMessage(limitUntil: string): string {
  const hm = formatHmJst(limitUntil);
  return `Conductor は Claude の使用量の上限で ${hm} まで返事ができません。発言は受け取っていて、${hm} に順に返事をします`;
}

function windowsText(windows: readonly UsageWindow[], now: Date): string {
  return windows.map((w) => usageWindowText(w, now)).join("・");
}

const LEVEL_RANK: Record<UsageLevel, number> = { ok: 0, save: 1, stop: 2 };

/** 人間が使用量を気にするなと言っている間に、上限の手前に入ったときの文 */
export function waivedStopText(
  windows: readonly UsageWindow[],
  waivedUntil: number,
  now: Date,
): string {
  return `Claude の使用量が上限の手前です（${windowsText(windows, now)}）。人間が使用量を気にするなと言っているので、${formatHmJst(new Date(waivedUntil).toISOString())} まで契約枠は止めず、Claude の Worker もそのまま続けます。`;
}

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

/** agy の executor の pool (Antigravity の枠) */
export const ANTIGRAVITY_POOL_ID = "google-pro";
const ANTIGRAVITY_USAGE_TIMEOUT_MS = 60_000;
/** agy usage の窓の名前を、Console と水準の境目が読む窓の種類へ */
const AGY_WINDOW_KINDS: Record<string, string> = { "5h": "five_hour", weekly: "seven_day" };

/** agy usage --json の出力から、Worker のモデルが使う組の窓を 5時間・1週間の順で取り出す */
export function parseAgyUsage(stdout: string, model: string | null): UsageWindow[] {
  // 組ごとに枠が別で、既定のモデルは Gemini の組を使う
  const group = model && /claude|gpt/i.test(model) ? /claude|gpt/i : /gemini/i;
  try {
    const out = JSON.parse(stdout.trim()) as { command?: { data?: { groups?: unknown } } };
    const groups = out.command?.data?.groups;
    if (!Array.isArray(groups)) return [];
    const windows: UsageWindow[] = [];
    for (const g of groups as { name?: unknown; buckets?: unknown }[]) {
      if (typeof g?.name !== "string" || !group.test(g.name) || !Array.isArray(g.buckets)) continue;
      for (const b of g.buckets as Record<string, unknown>[]) {
        const kind = typeof b?.window === "string" ? AGY_WINDOW_KINDS[b.window] : undefined;
        if (!kind || typeof b.remaining_fraction !== "number") continue;
        windows.push({
          kind,
          percent_used: Math.round((1 - b.remaining_fraction) * 1000) / 10,
          resets_at: isoOrNull(b.reset_time),
        });
      }
    }
    const order = ["five_hour", "seven_day"];
    return windows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  } catch {
    return [];
  }
}

/** Conductor の台の agy で測る。枠はアカウントごとなので、どの台で測っても同じ値になる */
async function measureAgyWindows(caps: Caps, model: string | null): Promise<UsageWindow[]> {
  const r = await caps
    .processRun(["sh", "-c", 'PATH="/opt/homebrew/bin:$PATH" exec agy usage --json'], {
      timeoutMs: ANTIGRAVITY_USAGE_TIMEOUT_MS,
    })
    .catch(() => null);
  if (!r || r.exitCode !== 0) return [];
  return parseAgyUsage(r.stdout, model);
}

// --- 使用量の測り方の抽象 (UsageSource) ---
// pool ごとに「何を・どうやって測るか」「止める水準で pool を止めるか」「水準変化で
// Conductor を起こすか」だけが違う。測る周期・Hub への書き込み・変化の検知は
// poolUsageTick が一本で担う。新しい実行先の枠は USAGE_SOURCES へ1件足せばよい。

/** Hub の executor 一覧の、測る側が要る分だけの形 */
export interface ExecutorSummary {
  id: string;
  kind?: string;
  pool_id?: string | null;
  config?: { ssh_host?: unknown; model?: unknown };
}

export interface UsageSource {
  poolId: string;
  /** ブリーフや文に出す名前 */
  label: string;
  /** pool が Hub に無いときに作る説明 */
  description: string;
  measureEveryMs: number;
  /** 止める水準で pool を戻る時刻まで止めるか */
  pauseOnStop: boolean;
  measure: (caps: Caps, executors: readonly ExecutorSummary[]) => Promise<UsageWindow[]>;
  /** 水準が変わったときに Conductor へ伝える文。無い source は起こさない */
  levelChangeText?: (
    prev: UsageLevel,
    next: UsageLevel,
    windows: readonly UsageWindow[],
    pausedUntil: string | null,
    now: Date,
  ) => string;
  /** ブリーフの水準の注記。無い source は注記なし */
  briefTag?: (level: UsageLevel) => string;
}

export const USAGE_SOURCES: readonly UsageSource[] = [
  {
    poolId: CLAUDE_USAGE_POOL_ID,
    label: "Claude",
    description: "Claude の契約枠",
    measureEveryMs: USAGE_MEASURE_EVERY_MS,
    pauseOnStop: true,
    measure: (caps) => measureWindows(caps),
    levelChangeText,
    briefTag: (level) =>
      level === "stop"
        ? "（上限の手前：Claude の Worker は止める）"
        : level === "save"
          ? "（節約中：新しい作業は Muse へ）"
          : "",
  },
  {
    poolId: MUSE_POOL_ID,
    label: "Muse",
    description: "Muse の契約枠",
    measureEveryMs: MUSE_USAGE_MEASURE_EVERY_MS,
    pauseOnStop: false,
    measure: (caps, executors) => {
      const muse = executors.find((e) => agentDefinition(e.kind ?? "")?.usage === "muse");
      if (!muse) return Promise.resolve([]);
      const host = muse.config?.ssh_host;
      // ssh_host は登録で必須。無ければ補わずに誤りにする
      if (typeof host !== "string" || !host) {
        return Promise.reject(new Error(`executor ${muse.id} の config.ssh_host がありません`));
      }
      return measureMuseWindows(caps, host);
    },
    briefTag: (level) => (level === "stop" ? "（週間の上限に到達）" : ""),
  },
  {
    poolId: ANTIGRAVITY_POOL_ID,
    label: "agy",
    description: "Antigravity の枠（Gemini アプリの枠とは別）",
    measureEveryMs: USAGE_MEASURE_EVERY_MS,
    pauseOnStop: false,
    measure: (caps, executors) => {
      const agy = executors.find((e) => agentDefinition(e.kind ?? "")?.usage === "antigravity");
      if (!agy) return Promise.resolve([]);
      const model = typeof agy.config?.model === "string" ? agy.config.model : null;
      return measureAgyWindows(caps, model);
    },
    briefTag: (level) => (level === "stop" ? "（上限の手前）" : ""),
  },
];

/** pool ごとの測った記録 (state.poolUsage の値) */
export interface PoolUsageEntry {
  usage: PoolUsage | null;
  loaded: boolean;
  poolKnown: boolean;
  measuredAt: number | null;
  reportedAt: number | null;
  /** 上限の手前で、人間の言いつけにより契約枠を止めずにいるか */
  waived?: boolean;
}

export function poolUsageEntry(poolId: string): PoolUsageEntry {
  let entry = state.poolUsage[poolId];
  if (!entry) {
    entry = { usage: null, loaded: false, poolKnown: false, measuredAt: null, reportedAt: null };
    state.poolUsage[poolId] = entry;
  }
  return entry;
}

/** いま分かっている pool の使用量 (G-15 などが読む) */
export function currentUsage(poolId: string): PoolUsage | null {
  return state.poolUsage[poolId]?.usage ?? null;
}

export interface PoolUsageTickResult {
  /** 水準が変わったときの、Conductor へ伝える文と起こす鍵 */
  wake: UsageWake | null;
  reported: boolean;
  /** 使用量の上限の知らせを Console の会話に出したら true */
  limitNotified?: boolean;
}

/**
 * 1つの source の使用量を測り、Hub の pool に書く。止める source は水準が止める側なら
 * pool を戻る時刻まで止め、抜けたら外す。前回の水準は Hub に残るので、
 * 起動し直しても同じ水準で二度起こさない
 */
export async function poolUsageTick(
  source: UsageSource,
  caps: Caps,
  hubUrl: string,
  now: Date,
  executors: readonly ExecutorSummary[],
  measure: UsageSource["measure"] = source.measure,
  /** 人間が使用量を気にするなと言った言いつけの期限。上限の手前で止める前にだけ引く */
  waiver: () => Promise<number | null> = async () => null,
): Promise<PoolUsageTickResult> {
  const result: PoolUsageTickResult = { wake: null, reported: false };
  const entry = poolUsageEntry(source.poolId);
  if (entry.measuredAt && now.getTime() - entry.measuredAt < source.measureEveryMs) {
    return result;
  }
  entry.measuredAt = now.getTime();
  const windows = await measure(caps, executors).catch(() => [] as UsageWindow[]);
  if (windows.length === 0) return result;
  if (!entry.loaded) {
    const pools = (await hubGet(caps.fetch, hubUrl, "/v1/pools").catch(() => null)) as {
      items?: { id: string; usage?: PoolUsage | null }[];
    } | null;
    if (!pools) return result;
    entry.poolKnown = (pools.items ?? []).some((p) => p.id === source.poolId);
    entry.usage = pools.items?.find((p) => p.id === source.poolId)?.usage ?? null;
    entry.loaded = true;
  }
  const prev = entry.usage;
  const prevLevel = prev?.level ?? "ok";
  const level = usageLevelOf(windows);
  const body: Record<string, unknown> = {};
  let pausedByUsage = prev?.paused_by_usage === true;
  let pausedUntil: string | null = null;
  let waivedUntil: number | null = null;
  if (source.pauseOnStop && level === "stop") {
    const until = await waiver().catch(() => null);
    if (until !== null && now.getTime() < until) waivedUntil = until;
  }
  const wasWaived = entry.waived === true;
  if (source.pauseOnStop) {
    if (waivedUntil !== null) {
      // 人間の命令が使用量より先なので、止めていた枠も外す
      if (pausedByUsage) {
        body.paused_until = null;
        pausedByUsage = false;
      }
    } else if (level === "stop") {
      pausedUntil = stopUntilOf(windows);
      if (pausedUntil) {
        body.paused_until = pausedUntil;
        pausedByUsage = true;
      }
    } else if (pausedByUsage) {
      body.paused_until = null;
      pausedByUsage = false;
    }
  }
  const usage: PoolUsage = {
    windows,
    level,
    measured_at: now.toISOString(),
    ...(pausedByUsage && source.pauseOnStop ? { paused_by_usage: true } : {}),
  };
  // Claude の窓が 100% なら、Conductor が返事できないことを Console の会話に1回だけ出す。
  // 前回の窓 (Hub に残る) と同じ戻る時刻なら出し直さない。出すのに失敗したら
  // pool も前のままにして、次の回でやり直す
  const isClaude = source.poolId === CLAUDE_USAGE_POOL_ID;
  const limitUntil = isClaude ? usageLimitUntilOf(windows) : null;
  const prevLimitUntil = isClaude && prev ? usageLimitUntilOf(prev.windows) : null;
  if (limitUntil && prevLimitUntil !== limitUntil && state.usageLimitNotifiedUntil !== limitUntil) {
    const posted = await hubPost(caps.fetch, hubUrl, "/v1/console/replies", {
      text: usageLimitMessage(limitUntil),
      finalized: true,
    }).catch(() => null);
    if (!posted) return result;
    state.usageLimitNotifiedUntil = limitUntil;
    result.limitNotified = true;
  }
  const changed =
    !prev ||
    level !== prevLevel ||
    windowsMoved(prev.windows, windows) ||
    "paused_until" in body ||
    now.getTime() - (entry.reportedAt ?? 0) >= USAGE_REPORT_EVERY_MS;
  if (changed) {
    const put = await hubPut(caps.fetch, hubUrl, `/v1/pools/${source.poolId}`, {
      ...body,
      // まだ無い pool を作るときは、容量と止める期限を明示する (Hub は補わない)
      ...(entry.poolKnown
        ? {}
        : {
            description: source.description,
            capacity: null,
            paused_until: body.paused_until ?? null,
          }),
      usage,
    }).catch(() => null);
    // Hub に書けなければ水準も前のままにし、次の回でやり直す
    if (!put) return result;
    entry.poolKnown = true;
    entry.reportedAt = now.getTime();
    result.reported = true;
  }
  entry.usage = usage;
  // Conductor の様子に上限で止まっていることと戻る時刻を載せ、窓が戻ったら消す
  if (isClaude) {
    if (limitUntil && state.conductorUsageLimitUntil !== limitUntil) {
      await updateConductorState(caps.fetch, hubUrl, {
        state: state.conductorWorking ? "working" : "idle",
        usageLimitUntil: limitUntil,
        now,
      }).catch(() => undefined);
    } else if (!limitUntil && (prevLimitUntil || state.conductorUsageLimitUntil)) {
      state.usageLimitNotifiedUntil = null;
      await updateConductorState(caps.fetch, hubUrl, {
        state: state.conductorWorking ? "working" : "idle",
        usageLimitUntil: null,
        now,
      }).catch(() => undefined);
    }
  }
  entry.waived = waivedUntil !== null;
  // 言いつけの期限が切れて止めに回ったときも、水準の変化と同じく伝える
  const waiverFlipped = level === "stop" && wasWaived !== entry.waived;
  if (source.levelChangeText && (level !== prevLevel || waiverFlipped)) {
    const driving = windows.map((w) => w.resets_at ?? "").join(",");
    const waived = waivedUntil !== null;
    result.wake = {
      reason: waived
        ? waivedStopText(windows, waivedUntil as number, now)
        : source.levelChangeText(prevLevel, level, windows, pausedUntil, now),
      key: `usage:${source.poolId}:${level}${waived ? ":waived" : ""}:${driving}`,
      poolId: source.poolId,
      level,
      // 上限に達した・明けたは Conductor が動く必要がある。それ以外の水準の変化はお知らせ
      attention: !waived && (level === "stop" || prevLevel === "stop"),
    };
  }
  return result;
}

export interface UsageWake {
  reason: string;
  key: string;
  poolId: string;
  level: UsageLevel;
  attention: boolean;
}

function setClaudeExecutorIds(items: readonly ExecutorSummary[]): void {
  state.claudeExecutorIds = items
    .filter((e) => e.pool_id === CLAUDE_USAGE_POOL_ID)
    .map((e) => e.id);
}

/** G-15・G-17 が使う Claude の id を、まだ読んでいなければその場で読む (起動直後は使用量の見回りが一度も走っていない) */
export async function ensureClaudeExecutorIds(caps: Caps, hubUrl: string): Promise<void> {
  if (state.claudeExecutorIds.length > 0) return;
  const executors = (await hubGet(caps.fetch, hubUrl, "/v1/executors").catch(() => null)) as {
    items?: ExecutorSummary[];
  } | null;
  setClaudeExecutorIds(executors?.items ?? []);
}

/** 全 source の使用量を測る。executor 一覧は1回だけ読み、G-15 用の Claude の id も更新する */
export async function usageTicks(
  caps: Caps,
  hubUrl: string,
  now: Date = new Date(),
  measures: Partial<Record<string, UsageSource["measure"]>> = {},
): Promise<{ wakes: UsageWake[] }> {
  const executors = (await hubGet(caps.fetch, hubUrl, "/v1/executors").catch(() => null)) as {
    items?: ExecutorSummary[];
  } | null;
  const items = executors?.items ?? [];
  setClaudeExecutorIds(items);
  const wakes: UsageWake[] = [];
  for (const source of USAGE_SOURCES) {
    const r = await poolUsageTick(source, caps, hubUrl, now, items, measures[source.poolId], () =>
      fetchUsageGrant(caps.fetch, hubUrl),
    ).catch(() => null);
    if (r?.wake) wakes.push(r.wake);
  }
  return { wakes };
}

/** 通知のブリーフの使用量の行 (source の並び順) */
export function usageBriefLines(now: Date): string[] {
  const lines: string[] = [];
  for (const source of USAGE_SOURCES) {
    const usage = currentUsage(source.poolId);
    if (!usage || usage.windows.length === 0) continue;
    const tag = source.briefTag?.(usage.level) ?? "";
    lines.push(`- ${source.label} の使用量：${windowsText(usage.windows, now)}${tag}`);
  }
  return lines;
}
