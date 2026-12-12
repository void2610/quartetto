// 起こす文を作って渡すのは flush だけ。見つけた側は enqueue するだけ (docs/design/conductor-wake.md 2 節)
import { type BriefItem, briefItems, briefLines, briefRecord } from "./brief.js";
import type { Caps } from "./caps.js";
import { markUnanswered } from "./console-reply-guard.js";
import { hubPost } from "./hub-client.js";
import { noteHandled } from "./lease-motion.js";
import { type WakeCategory, type WakeEvent, type WakeQueueState, state } from "./state.js";
import { applyRecheck, recheckVerdicts } from "./wake-recheck.js";

export type {
  WakeCategory,
  WakeEvent,
  WakeInflight,
  WakeQueueState,
  WakeRecheck,
} from "./state.js";
export { emptyWakeQueue } from "./state.js";

/** 人間の発言を集める時間。連続した発言と go の連打を1回にまとめるが、数秒に抑えて返事を遅らせない */
export const HUMAN_GATHER_MS = 5_000;
export const ATTENTION_GATHER_MS = 30_000;
export const WAKE_MIN_INTERVAL_MS = 5 * 60_000;
/** 送りかけの目印がこの時間会話に出なければ同じ連番で送り直す */
export const WAKE_REDELIVER_MS = 60_000;
export const WAKE_MAX_ATTEMPTS = 5;
/** これより古いお知らせは本文を出さず数だけにする */
export const INFO_STALE_MS = 2 * 60 * 60_000;
/** まとめを使い回す時間 (gh・git を毎回呼ばない) */
export const BRIEF_CACHE_MS = 30_000;
/** 確かめに読む直近の発言の数 */
export const WAKE_CHECK_MESSAGES = 40;
/** ターンがこの長さを超えたら、終わりの知らせを取り逃がしたものとして途中でないとみなす */
export const MID_TURN_WINDOW_MS = 30 * 60_000;
/** 1回あたりに Conductor が読み直す文脈の推定 (トークン)。Console の統計の推定に使う */
export const TOKENS_PER_WAKE = 420_000;
const SEEN_LIMIT = 500;

export const WAKE_QUEUE_FILE = ".local/share/quartetto/wake-queue.json";
export const WAKE_LOG_FILE = ".local/share/quartetto/wake.log";

function wq(): WakeQueueState {
  return state.wakeQueue;
}

/** 目印。会話にこれが出たら、その連番の文は届いた */
export function wakeMarker(seq: number): string {
  return `[qt-wake] #${seq} `;
}

/** ターンの途中に $.prompt.submit で渡した文はターンが終わるまで届かない (古い文がたまる) */
export function isMidTurn(now: number = Date.now()): boolean {
  if (!state.conductorWorking) return false;
  const started = state.turnStartedAt ? Date.parse(state.turnStartedAt) : Number.NaN;
  return !Number.isFinite(started) || now - started < MID_TURN_WINDOW_MS;
}

/** 届いた起こしに載った lease を、Conductor が処理中として残す */
function markHandled(events: WakeEvent[], now: number): void {
  for (const e of events) {
    if (e.kind === "worker") noteHandled(e.ref.replace(/#still$/, ""), new Date(now));
  }
}

export function isUsageLimited(now: number): boolean {
  const until = state.conductorUsageLimitUntil;
  return until !== null && Date.parse(until) > now;
}

export interface EnqueueInput {
  kind: string;
  ref: string;
  action: string;
  category: WakeCategory;
  text: string;
  /** 二度起こさないための鍵。既に見たものなら入れない */
  dedupe?: string;
  messageId?: string;
  recheck?: WakeEvent["recheck"];
  refresh?: WakeEvent["refresh"];
  /** 同じ kind・ref の別の action を消して新しい方だけ残す (Worker・PR の状態) */
  replaceRef?: boolean;
}

/** 出来事がまとめている発言の id すべて */
export function messageIdsOf(e: WakeEvent): string[] {
  return e.messageIds ?? (e.messageId ? [e.messageId] : []);
}

/** 出来事を控えに入れる。入れたら true (既に見た鍵なら false) */
export function enqueue(input: EnqueueInput, now: number = Date.now()): boolean {
  const q = wq();
  if (input.dedupe) {
    if (q.seen.includes(input.dedupe)) return false;
    q.seen = [...q.seen, input.dedupe].slice(-SEEN_LIMIT);
  }
  const key = `${input.kind}:${input.ref}:${input.action}`;
  let items = q.items;
  if (input.replaceRef) {
    items = items.filter(
      (e) => !(e.kind === input.kind && e.ref === input.ref && e.action !== input.action),
    );
  }
  const found = items.find((e) => e.key === key);
  if (found) {
    items = items.map((e) =>
      e.key === key
        ? {
            ...e,
            count: e.count + 1,
            lastAt: now,
            text: input.text,
            category: rankMax(e.category, input.category),
            recheck: input.recheck ?? e.recheck,
            refresh: input.refresh ?? e.refresh,
            ...(input.messageId
              ? {
                  messageId: input.messageId,
                  messageIds: [...new Set([...messageIdsOf(e), input.messageId])],
                }
              : {}),
          }
        : e,
    );
  } else {
    items = [
      ...items,
      {
        key,
        kind: input.kind,
        ref: input.ref,
        action: input.action,
        category: input.category,
        text: input.text,
        count: 1,
        firstAt: now,
        lastAt: now,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.recheck ? { recheck: input.recheck } : {}),
        ...(input.refresh ? { refresh: input.refresh } : {}),
      },
    ];
  }
  q.items = items;
  if (input.category === "human") q.stopped = false;
  return true;
}

const CATEGORY_RANK: Record<WakeCategory, number> = { info: 0, attention: 1, human: 2 };
function rankMax(a: WakeCategory, b: WakeCategory): WakeCategory {
  return CATEGORY_RANK[a] >= CATEGORY_RANK[b] ? a : b;
}

/** 二度起こさない鍵を prefix ごと忘れる (Worker の状態が別へ変わったら、同じ状態への再訪を起こせるように) */
export function forgetSeen(prefix: string): void {
  const q = wq();
  q.seen = q.seen.filter((k) => !k.startsWith(prefix));
}

export function hasSeen(key: string): boolean {
  return wq().seen.includes(key);
}

/** 起動し直しの文を送り出し直前に作り直す関数。wake.ts が登録する */
export type RestartTextRefresher = (caps: Caps, hubUrl: string) => Promise<string | null>;
let restartRefresher: RestartTextRefresher | null = null;
export function registerRestartRefresher(fn: RestartTextRefresher | null): void {
  restartRefresher = fn;
}

/** 控えにあるその lease の Worker 状態の出来事を消す (いまの状態が作業中なら古い注意を残さない) */
export function dropQueuedWorkerState(lease: string): void {
  const q = wq();
  q.items = q.items.filter((e) => !(e.kind === "worker" && e.ref === lease));
}

/** 次に送るべき時刻 (ms)。送るものが無ければ null */
export function nextFlushAt(now: number): number | null {
  const q = wq();
  if (q.inflight) return null;
  if (isUsageLimited(now)) return null;
  const pending = q.items.filter((e) => e.category !== "info");
  const human = pending.filter((e) => e.category === "human");
  if (human.length > 0) return Math.min(...human.map((e) => e.firstAt)) + HUMAN_GATHER_MS;
  if (q.stopped) return null;
  if (q.heldByLimit && q.items.length > 0) return now;
  const attention = pending.filter((e) => e.category === "attention");
  if (attention.length === 0) return null;
  if (attention.some((e) => e.kind === "restart" || e.kind === "compact")) return now;
  const gathered = Math.min(...attention.map((e) => e.firstAt)) + ATTENTION_GATHER_MS;
  return Math.max(gathered, q.lastWakeAt + WAKE_MIN_INTERVAL_MS);
}

export async function homeDir(caps: Caps): Promise<string> {
  if (typeof caps.processRun !== "function") return "";
  const r = await caps.processRun(["printenv", "HOME"]).catch(() => null);
  return r && r.exitCode === 0 ? r.stdout.trim() : "";
}

let persistChain: Promise<void> = Promise.resolve();
let persistVersion = 0;
let persistedVersion = 0;

/** 控えを書く。呼び出し順に直列化し、古い snapshot が新しい控えを上書きしない */
export async function persistWakeQueue(caps: Caps): Promise<void> {
  if (typeof caps.fsWrite !== "function") return;
  const { items, seq, lastWakeAt, inflight, seen, lastBrief, heldByLimit, stopped } = wq();
  const snapshot = JSON.stringify({
    items,
    seq,
    lastWakeAt,
    inflight,
    seen,
    lastBrief,
    heldByLimit,
    stopped,
  });
  const version = ++persistVersion;
  const write = persistChain.then(async () => {
    if (version <= persistedVersion) return;
    const home = await homeDir(caps);
    if (!home) return;
    await caps.fsWrite?.(`${home}/${WAKE_QUEUE_FILE}`, snapshot).catch(() => undefined);
    persistedVersion = version;
  });
  persistChain = write.catch(() => undefined);
  await write;
}

/** 同じ key の出来事を1件に統合する (復元で送りかけ・控え・現在の控えが重なっても二重にしない) */
function mergeWakeEvents(events: WakeEvent[]): WakeEvent[] {
  const byKey = new Map<string, WakeEvent>();
  for (const e of events) {
    const prev = byKey.get(e.key);
    if (!prev) {
      byKey.set(e.key, e);
      continue;
    }
    const newer = e.lastAt >= prev.lastAt ? e : prev;
    const ids = [...new Set([...messageIdsOf(prev), ...messageIdsOf(e)])];
    byKey.set(e.key, {
      ...newer,
      count: Math.max(prev.count, e.count),
      firstAt: Math.min(prev.firstAt, e.firstAt),
      lastAt: Math.max(prev.lastAt, e.lastAt),
      category: rankMax(prev.category, e.category),
      ...(ids.length > 0 ? { messageId: ids[ids.length - 1], messageIds: ids } : {}),
    });
  }
  return [...byKey.values()];
}

/** 起動し直した後、控えと鍵を読み戻す。送りかけは控えへ戻して統合し、復元後の控えを書き直す */
export async function restoreWakeQueue(caps: Caps): Promise<number> {
  if (typeof caps.fsRead !== "function") return 0;
  const home = await homeDir(caps);
  if (!home) return 0;
  try {
    const saved = JSON.parse(
      await caps.fsRead(`${home}/${WAKE_QUEUE_FILE}`),
    ) as Partial<WakeQueueState>;
    const q = wq();
    let back = saved.inflight?.events ?? [];
    if (back.length > 0 && saved.inflight && caps.recentMessages) {
      const recent = await caps.recentMessages(WAKE_CHECK_MESSAGES).catch(() => []);
      if (recent.some((m) => m.text.includes(wakeMarker(saved.inflight?.seq ?? -1)))) back = [];
    }
    q.items = mergeWakeEvents([...back, ...(saved.items ?? []), ...q.items]);
    q.seq = Math.max(q.seq, saved.seq ?? 0);
    q.lastWakeAt = Math.max(q.lastWakeAt, saved.lastWakeAt ?? 0);
    q.seen = [...new Set([...(saved.seen ?? []), ...q.seen])].slice(-SEEN_LIMIT);
    q.lastBrief = saved.lastBrief ?? q.lastBrief;
    q.heldByLimit = saved.heldByLimit ?? q.heldByLimit;
    q.fullBriefNext = true;
    await persistWakeQueue(caps);
    return q.items.length;
  } catch {
    return 0;
  }
}

/** 起こした記録を手元の wake.log と Hub のイベント conductor.wake に残す (作り直しの前後で回数を比べる) */
async function recordWake(
  caps: Caps,
  hubUrl: string,
  entry: {
    at: number;
    seq: number;
    trigger: string;
    route: "submit" | "context";
    events: readonly WakeEvent[];
    chars: number;
  },
): Promise<void> {
  const counts: Record<WakeCategory, number> = { human: 0, attention: 0, info: 0 };
  for (const e of entry.events) counts[e.category] += 1;
  const payload = {
    seq: entry.seq,
    trigger: entry.trigger,
    route: entry.route,
    counts,
    chars: entry.chars,
  };
  const line = JSON.stringify({ at: new Date(entry.at).toISOString(), ...payload });
  if (typeof caps.processRun === "function") {
    await caps
      .processRun([
        "sh",
        "-c",
        'd="$HOME/.local/share/quartetto"; mkdir -p "$d" && printf "%s\\n" "$1" >> "$d/wake.log"',
        "sh",
        line,
      ])
      .catch(() => undefined);
  }
  if (hubUrl) {
    await hubPost(caps.fetch, hubUrl, "/v1/events", { type: "conductor.wake", payload }).catch(
      () => undefined,
    );
  }
}

async function recordDelivered(caps: Caps, hubUrl: string, id: string): Promise<void> {
  await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${id}/delivered`, {}).catch(
    () => undefined,
  );
}

function sectionOf(
  e: WakeEvent,
): "human" | "worker" | "pr" | "restart" | "compact" | "other" | "info" {
  if (e.category === "info") return "info";
  if (e.kind === "human") return "human";
  if (e.kind === "worker") return "worker";
  if (e.kind === "pr") return "pr";
  if (e.kind === "restart") return "restart";
  if (e.kind === "compact") return "compact";
  return "other";
}

const SECTION_TITLES = {
  restart: "起動し直し",
  compact: "文脈の圧縮",
  human: "人間",
  worker: "Worker",
  pr: "PR",
  other: "要対応",
  info: "お知らせ",
} as const;

function eventLine(e: WakeEvent): string {
  const times = e.count > 1 ? `（${e.count}回）` : "";
  return `- ${e.text}${times}`;
}

/** 起こす文を作る (2.5 節の形)。見出しに数、節は 起動し直し・文脈の圧縮・人間・Worker・PR・要対応・お知らせ・いまの状態 の順 */
export function composeWakeText(
  seq: number,
  events: readonly WakeEvent[],
  briefSection: readonly string[],
  now: number,
  options: { limitLifted?: boolean; briefFull?: boolean } = {},
): string {
  const by = {
    restart: [] as WakeEvent[],
    compact: [] as WakeEvent[],
    human: [] as WakeEvent[],
    worker: [] as WakeEvent[],
    pr: [] as WakeEvent[],
    other: [] as WakeEvent[],
    info: [] as WakeEvent[],
  };
  for (const e of events) by[sectionOf(e)].push(e);
  const heads: string[] = [];
  if (by.restart.length > 0) heads.push("起動し直し");
  if (by.compact.length > 0) heads.push("文脈の圧縮");
  for (const s of ["human", "worker", "pr", "other"] as const) {
    if (by[s].length > 0) heads.push(`${SECTION_TITLES[s]} ${by[s].length}`);
  }
  if (heads.length === 0 && by.info.length > 0) heads.push(`お知らせ ${by.info.length}`);
  const title = `${wakeMarker(seq)}${heads.join("・")}${options.limitLifted ? "（上限の間にたまった分）" : ""}`;
  const lines = [title.trimEnd()];
  for (const s of ["restart", "compact", "human", "worker", "pr", "other"] as const) {
    if (by[s].length === 0) continue;
    lines.push(`■ ${SECTION_TITLES[s]}`);
    for (const e of by[s]) lines.push(eventLine(e));
  }
  if (by.info.length > 0) {
    const fresh = by.info.filter((e) => now - e.lastAt < INFO_STALE_MS);
    const stale = by.info.length - fresh.length;
    lines.push(`■ ${SECTION_TITLES.info}`);
    for (const e of fresh) lines.push(eventLine(e));
    if (stale > 0) lines.push(`- ほか ${stale} 件`);
  }
  if (briefSection.length > 0) {
    lines.push(options.briefFull ? "■ いまの状態" : "■ いまの状態（変わった分）");
    lines.push(...briefSection);
  }
  return lines.join("\n");
}

let briefCache: { at: number; items: BriefItem[] } | null = null;

/** テスト用: まとめの使い回しを捨てる */
export function resetBriefCache(): void {
  briefCache = null;
}

async function currentBrief(
  caps: Caps,
  hubUrl: string,
  now: number,
  force = false,
): Promise<BriefItem[] | null> {
  const root = caps.sessionRoot?.() ?? null;
  if (!root || !hubUrl) return null;
  if (!force && briefCache && now - briefCache.at < BRIEF_CACHE_MS) return briefCache.items;
  const items = await briefItems(caps, hubUrl, root, new Date(now)).catch(() => null);
  if (items) briefCache = { at: now, items };
  return items;
}

export interface FlushOptions {
  now?: number;
  /** 何が送り出しを促したか (wake.log の trigger) */
  trigger?: string;
}

export interface FlushResult {
  sent: boolean;
  seq?: number;
  text?: string;
  /** 送らなかった理由 */
  reason?: string;
}

let flushing = false;

/** 控えを1回の起こしにまとめて送る。送れない様子 (2.7 節) なら控えに残す */
export async function flushWake(
  caps: Caps,
  hubUrl: string,
  options: FlushOptions = {},
): Promise<FlushResult> {
  if (flushing) return { sent: false, reason: "flushing" };
  flushing = true;
  try {
    await confirmWake(caps, hubUrl, options.now ?? Date.now()).catch(() => undefined);
    return await flushOnce(caps, hubUrl, options);
  } finally {
    flushing = false;
  }
}

async function flushOnce(caps: Caps, hubUrl: string, options: FlushOptions): Promise<FlushResult> {
  const now = options.now ?? Date.now();
  const q = wq();
  if (q.inflight) return { sent: false, reason: "inflight" };
  if (isUsageLimited(now)) {
    if (q.items.some((e) => e.category !== "info")) q.heldByLimit = true;
    await persistWakeQueue(caps);
    return { sent: false, reason: "usage_limited" };
  }
  if (isMidTurn(now)) return { sent: false, reason: "mid_turn" };
  if (state.compacting) return { sent: false, reason: "compacting" };
  const due = nextFlushAt(now);
  if (due === null || due > now) return { sent: false, reason: "not_due" };

  if (restartRefresher && q.items.some((e) => e.refresh === "restart")) {
    const fresh = await restartRefresher(caps, hubUrl).catch(() => null);
    if (fresh) {
      q.items = q.items.map((e) => (e.refresh === "restart" ? { ...e, text: fresh } : e));
    }
  }
  const brief = await currentBrief(
    caps,
    hubUrl,
    now,
    q.items.some((e) => e.kind === "restart"),
  );
  // 確かめの間に控えへ入った項目を失わないよう、判定は確かめ終えた時点の控えに当てる
  const verdicts = await recheckVerdicts(q.items, { caps, hubUrl, brief });
  const events = applyRecheck(q.items, verdicts);
  if (!events.some((e) => e.category !== "info") && !q.heldByLimit) {
    q.items = events;
    await persistWakeQueue(caps);
    return { sent: false, reason: "only_info" };
  }
  const full = q.fullBriefNext;
  const section = brief ? briefLines(q.lastBrief, brief, full) : [];
  const limitLifted = q.heldByLimit;
  const seq = q.seq + 1;
  const text = composeWakeText(seq, events, section, now, { limitLifted, briefFull: full });
  const hasHuman = events.some((e) => e.category === "human");
  const trigger =
    options.trigger ??
    (limitLifted
      ? "limit_lifted"
      : events.some((e) => e.kind === "restart")
        ? "restart"
        : events.some((e) => e.kind === "compact")
          ? "compact"
          : hasHuman
            ? "human"
            : "attention");

  const dropOf = (result: unknown): string | null =>
    result && typeof result === "object" && "drop" in result
      ? String((result as { drop: unknown }).drop)
      : null;
  let asUser = false;
  let drop = dropOf(await caps.promptSubmit(text).catch((e: unknown) => ({ drop: String(e) })));
  // FIX-69: 人間がアプリで止めたセッションは mod の通知を落とす。人間の発言があるときだけ人間の言葉として渡す
  if (drop && /stopped/i.test(drop)) {
    if (!hasHuman || !caps.promptSubmitAsUser) {
      q.stopped = true;
      q.items = events;
      await persistWakeQueue(caps);
      return { sent: false, reason: "stopped" };
    }
    asUser = true;
    drop = dropOf(await caps.promptSubmitAsUser(text).catch((e: unknown) => ({ drop: String(e) })));
  }
  if (drop) {
    q.items = events;
    await persistWakeQueue(caps);
    return { sent: false, reason: `drop: ${drop}` };
  }
  q.seq = seq;
  q.items = [];
  markHandled(events, now);
  q.lastWakeAt = now;
  q.heldByLimit = false;
  q.stopped = false;
  q.fullBriefNext = false;
  if (brief) q.lastBrief = briefRecord(brief);
  // 目印を確かめられない環境では送りかけを持たない (持つと次の起こしが永久に止まる)
  q.inflight = caps.recentMessages
    ? { seq, text, events, attempts: 1, lastAt: now, ...(asUser ? { asUser } : {}) }
    : null;
  if (!q.inflight) {
    for (const e of events)
      for (const id of messageIdsOf(e)) await recordDelivered(caps, hubUrl, id);
  }
  await persistWakeQueue(caps);
  await recordWake(caps, hubUrl, {
    at: now,
    seq,
    trigger,
    route: "submit",
    events,
    chars: text.length,
  });
  return { sent: true, seq, text };
}

function markerSeen(recent: readonly { role: string; text: string }[], seq: number): boolean {
  const marker = wakeMarker(seq).trimEnd();
  return recent.some(
    (m) =>
      m.role === "user" &&
      (m.text.includes(`${marker} `) || m.text.includes(`${marker}\n`) || m.text.endsWith(marker)),
  );
}

/** 送りかけの目印が会話に出るまで同じ連番で送り直す (submit の drop は結果に出ないことがある) */
export async function confirmWake(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<{ confirmed: boolean; resent: boolean; gaveUp: boolean }> {
  const out = { confirmed: false, resent: false, gaveUp: false };
  const q = wq();
  const recent = caps.recentMessages
    ? await caps.recentMessages(WAKE_CHECK_MESSAGES).catch(() => null)
    : null;
  // ツールの結果に載せた人間の発言の確かめ
  if (recent) {
    const carried = q.items.filter((e) => (e.carriedSeqs ?? []).some((s) => markerSeen(recent, s)));
    if (carried.length > 0) {
      const done = new Set(carried.map((e) => e.key));
      q.items = q.items.filter((e) => !done.has(e.key));
      for (const e of carried)
        for (const id of messageIdsOf(e)) await recordDelivered(caps, hubUrl, id);
      await persistWakeQueue(caps);
    }
  }
  const inflight = q.inflight;
  if (!inflight) return out;
  if (!caps.recentMessages) {
    q.inflight = null;
    await persistWakeQueue(caps);
    return out;
  }
  if (recent && markerSeen(recent, inflight.seq)) {
    q.inflight = null;
    markHandled(inflight.events, now);
    for (const e of inflight.events) {
      for (const id of messageIdsOf(e)) await recordDelivered(caps, hubUrl, id);
    }
    await persistWakeQueue(caps);
    out.confirmed = true;
    return out;
  }
  if (now - inflight.lastAt < WAKE_REDELIVER_MS) return out;
  // ターンの途中は渡した文が会話に入るのを待っている (送り直すと二重になる)
  if (state.conductorWorking) return out;
  if (inflight.attempts >= WAKE_MAX_ATTEMPTS) {
    q.inflight = null;
    out.gaveUp = true;
    for (const e of inflight.events) {
      for (const id of messageIdsOf(e)) {
        await hubPost(caps.fetch, hubUrl, `/v1/console/messages/${id}/delivery-failed`, {})
          .then(() => undefined)
          .catch(() => undefined);
      }
    }
    await hubPost(caps.fetch, hubUrl, "/v1/events", {
      type: "console.delivery_failed",
      payload: {
        seq: inflight.seq,
        attempts: inflight.attempts,
        message_ids: inflight.events.flatMap(messageIdsOf),
      },
    }).catch(() => undefined);
    await persistWakeQueue(caps);
    return out;
  }
  const submit =
    inflight.asUser && caps.promptSubmitAsUser ? caps.promptSubmitAsUser : caps.promptSubmit;
  await submit(inflight.text).catch(() => undefined);
  q.inflight = { ...inflight, attempts: inflight.attempts + 1, lastAt: now };
  await persistWakeQueue(caps);
  out.resent = true;
  return out;
}

/** ツールの結果に添えた文は会話の読み返しに出ないことがあるため、返事を届いた証にする */
export async function confirmByReply(
  caps: Caps,
  hubUrl: string,
  ids: readonly string[],
): Promise<number> {
  const want = new Set(ids);
  const q = wq();
  let confirmed = 0;
  const hit = q.items.filter((e) => messageIdsOf(e).some((id) => want.has(id)));
  if (hit.length > 0) {
    const keys = new Set(hit.map((e) => e.key));
    q.items = q.items.filter((e) => !keys.has(e.key));
    for (const e of hit) for (const id of messageIdsOf(e)) await recordDelivered(caps, hubUrl, id);
    confirmed += hit.length;
  }
  if (q.inflight?.events.some((e) => messageIdsOf(e).some((id) => want.has(id)))) {
    for (const e of q.inflight.events) {
      for (const id of messageIdsOf(e)) await recordDelivered(caps, hubUrl, id);
    }
    confirmed += q.inflight.events.filter((e) => e.messageId).length;
    q.inflight = null;
  }
  if (confirmed > 0) await persistWakeQueue(caps);
  return confirmed;
}

/** 並べて呼んだ道具の context は1つを残して捨てられることがあるので、目印が出るまで載せ直す */
export async function carryHumanForToolContext(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<string | null> {
  await confirmWake(caps, hubUrl, now).catch(() => undefined);
  const q = wq();
  const humans = q.items.filter((e) => e.category === "human");
  if (humans.length === 0) return null;
  const first = humans.some((e) => (e.carriedSeqs ?? []).length === 0);
  const seq = q.seq + 1;
  q.seq = seq;
  const keys = new Set(humans.map((e) => e.key));
  q.items = q.items.map((e) =>
    keys.has(e.key) ? { ...e, carriedSeqs: [...(e.carriedSeqs ?? []), seq] } : e,
  );
  // context が捨てられても返事のガードが止められるよう、未返事として控える
  markUnanswered(
    humans.flatMap((e) =>
      messageIdsOf(e).map((id) => ({ id, action: humanHead(e), ref: null, text: null })),
    ),
  );
  const text = composeWakeText(seq, humans, [], now);
  await persistWakeQueue(caps);
  // 載せ直しは数えない (Conductor が文脈を読み直すのはターンの初めだけ)
  if (first) {
    await recordWake(caps, hubUrl, {
      at: now,
      seq,
      trigger: "human",
      route: "context",
      events: humans,
      chars: text.length,
    });
  }
  return text;
}

function humanHead(e: WakeEvent): string {
  return e.text.replace(/^\([^)]*\)\s*/, "").split("\n")[0] ?? "";
}

let armedAt: number | null = null;

/** テスト用 */
export function resetFlushTimer(): void {
  armedAt = null;
  flushing = false;
}

/** 次に送るべき時刻に送り出しを予約する。clock.sleep が無い環境では見回りの flush に任せる */
export function armFlush(caps: Caps, hubUrl: string, now: number = Date.now()): void {
  const due = nextFlushAt(now);
  if (due === null || !caps.clockSleep) return;
  if (armedAt !== null && armedAt <= due) return;
  armedAt = due;
  const wait = Math.max(0, due - now);
  void (async () => {
    await caps.clockSleep?.(wait).catch(() => undefined);
    if (armedAt === due) armedAt = null;
    await flushWake(caps, hubUrl).catch(() => undefined);
    armFlush(caps, hubUrl);
  })();
}
