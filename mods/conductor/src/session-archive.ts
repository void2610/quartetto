// Claude のセッション (claude-local の Remote Control の Worker・claude-cloud のクラウドのセッション) と
// Muse のサブチャットを片付ける。閉じる・取り消す・起動に失敗したときは後片付けの段が、
// 取りこぼしは見回り (sweepStaleSessions) が拾う (docs/design/worker-lifecycle.md の5節)
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import type { Caps } from "./caps.js";
import { archiveMuseThreadByUrl, listMuseThreads, museHostOf } from "./executors/muse.js";
import { hubGet } from "./hub-client.js";
import { waitsOutsideConductor } from "./task-waiting.js";
import { unwrapToolResult } from "./tool-result.js";

const REMOTE = "mcp__claude-code-remote__";
/** 見回りが1回で片付ける件数の上限 (ブラウザの操作は1件ずつ時間がかかる) */
export const SWEEP_ARCHIVE_LIMIT = 5;
/** 動き出して間もないセッションは、lease の記録が追いつく前なので触らない */
export const SWEEP_MIN_AGE_MS = 60 * 60_000;
export const QT_SESSION_TITLE_PREFIX = "[qt]";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export async function callRemote(
  caps: Caps,
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const res = await caps.toolCall({ tool: `${REMOTE}${name}`, ...input });
  if (res && typeof res === "object" && "deny" in res && typeof res.deny === "string") {
    throw new Error(`${name} が拒否されました: ${res.deny}`);
  }
  const out = unwrapToolResult(res);
  const rec = asRecord(out);
  return "ccr" in rec && Object.keys(rec).length === 1 ? rec.ccr : out;
}

/** lease のセッションをアーカイブする。セッションが無ければ null (起動に失敗した lease) */
export async function archiveLeaseSession(
  caps: Caps,
  lease: LeaseWithContext,
): Promise<string | null> {
  const id = lease.lease.external_ref?.session_id;
  if (typeof id !== "string" || !id) return null;
  await callRemote(caps, "archive_session", { session_id: id });
  return `セッションをアーカイブしました (${id})`;
}

export interface SessionRow {
  id: string;
  title: string;
  tags: string[];
  bucket: string;
  updatedAt: number | null;
}

/** list_sessions の結果を行にする。形が違う項目は読み飛ばす */
export function sessionRows(out: unknown): SessionRow[] {
  const rec = asRecord(out);
  const list = Array.isArray(out)
    ? out
    : Array.isArray(rec.sessions)
      ? rec.sessions
      : Array.isArray(rec.items)
        ? rec.items
        : [];
  const rows: SessionRow[] = [];
  for (const item of list) {
    const s = asRecord(item);
    const id = s.session_id ?? s.id;
    if (typeof id !== "string" || !id) continue;
    const updated = typeof s.updated_at === "string" ? Date.parse(s.updated_at) : Number.NaN;
    rows.push({
      id,
      title: typeof s.title === "string" ? s.title : "",
      tags: Array.isArray(s.tags) ? s.tags.filter((t): t is string => typeof t === "string") : [],
      bucket: String(s.status_bucket ?? s.status ?? "")
        .replace(/^SESSION_STATUS_BUCKET_/i, "")
        .toLowerCase(),
      updatedAt: Number.isNaN(updated) ? null : updated,
    });
  }
  return rows;
}

interface LeaseRef {
  id: string;
  task_id?: string | null;
  external_ref?: Record<string, unknown> | null;
}

const refOf = (l: LeaseRef, key: string): string | null => {
  const v = l.external_ref?.[key];
  return typeof v === "string" && v ? v : null;
};

/**
 * 片付けるセッションを選ぶ。Quartetto が立てたもの (題が [qt]・quartetto タグ・閉じた lease のセッション) で、
 * 動いている lease に結びつかず、動作中でなく、しばらく動いていないものだけ。人間が開いたものには触らない
 */
export function pickStaleSessions(
  rows: readonly SessionRow[],
  activeLeases: readonly LeaseRef[],
  releasedLeases: readonly LeaseRef[],
  now: number,
): SessionRow[] {
  const inUse = new Set<string>();
  for (const l of activeLeases) {
    const id = refOf(l, "session_id");
    if (id) inUse.add(id);
    // 使い回した Worker のセッションは、最初の lease の ID のタグで結びつく
    inUse.add(`lease:${l.id}`);
    const from = refOf(l, "assigned_from_lease_id");
    if (from) inUse.add(`lease:${from}`);
  }
  const released = new Set(
    releasedLeases.map((l) => refOf(l, "session_id")).filter((s): s is string => s !== null),
  );
  return rows.filter((r) => {
    if (inUse.has(r.id) || r.tags.some((t) => inUse.has(t))) return false;
    if (r.bucket === "working") return false;
    if (r.updatedAt === null || now - r.updatedAt < SWEEP_MIN_AGE_MS) return false;
    const ours =
      r.title.startsWith(QT_SESSION_TITLE_PREFIX) ||
      r.tags.includes("quartetto") ||
      released.has(r.id);
    return ours;
  });
}

export interface SessionSweepResult {
  sessions: string[];
  museThreads: string[];
}

/** lease を閉じた後に人間が止めた・人間を待つタスクのスレッドか。人間がそこで直接続けるので片付けない。引けなければ残す */
async function threadKeptForHuman(
  caps: Caps,
  hubUrl: string,
  released: readonly LeaseRef[],
  url: string,
): Promise<boolean> {
  const taskIds = new Set(
    released
      .filter((l) => refOf(l, "task_url") === url)
      .map((l) => l.task_id)
      .filter((id): id is string => typeof id === "string" && id !== ""),
  );
  for (const id of taskIds) {
    const task = (await hubGet(caps.fetch, hubUrl, `/v1/tasks/${id}`).catch(() => null)) as {
      data?: { waiting_on?: string | null } | null;
    } | null;
    if (!task || waitsOutsideConductor(task)) return true;
  }
  return false;
}

/** 動いている lease に結びつかない古い Quartetto のセッションと、閉じた lease の Muse のサブチャットを片付ける */
export async function sweepStaleSessions(
  caps: Caps,
  hubUrl: string,
  registry: { agents: unknown; hosts: unknown },
  activeLeases: readonly LeaseRef[],
  now: number,
): Promise<SessionSweepResult> {
  const result: SessionSweepResult = { sessions: [], museThreads: [] };
  const releasedOut = await hubGet(caps.fetch, hubUrl, "/v1/leases", {
    status: "released",
    limit: "50",
  }).catch(() => null);
  const released = ((releasedOut as { items?: LeaseRef[] } | null)?.items ?? []).filter(
    (l) => !activeLeases.some((a) => a.id === l.id),
  );

  const listed = await callRemote(caps, "list_sessions", { mine: true, limit: 100 }).catch(
    () => null,
  );
  if (listed) {
    for (const row of pickStaleSessions(sessionRows(listed), activeLeases, released, now).slice(
      0,
      SWEEP_ARCHIVE_LIMIT,
    )) {
      const ok = await callRemote(caps, "archive_session", { session_id: row.id }).then(
        () => true,
        () => false,
      );
      if (ok) result.sessions.push(row.title ? `${row.title} (${row.id})` : row.id);
    }
  }

  // Muse の閉じた lease のサブチャット。使い回さず作業ごとに分けるので、閉じたものは残さない
  const museHost = museHostOf(registry.agents, registry.hosts);
  const museUrls = new Set(
    released.map((l) => refOf(l, "task_url")).filter((u): u is string => u !== null),
  );
  const activeUrls = new Set(
    activeLeases.map((l) => refOf(l, "task_url")).filter((u): u is string => u !== null),
  );
  if (museHost && museUrls.size > 0) {
    const threads = await listMuseThreads(caps, museHost).catch(() => []);
    const stale = threads.filter((t) => museUrls.has(t.task_url) && !activeUrls.has(t.task_url));
    let archived = 0;
    for (const t of stale) {
      if (archived >= SWEEP_ARCHIVE_LIMIT) break;
      if (await threadKeptForHuman(caps, hubUrl, released, t.task_url)) continue;
      archived++;
      const ok = await archiveMuseThreadByUrl(caps, museHost, t.task_url).then(
        (r) => r.archived,
        () => false,
      );
      if (ok) result.museThreads.push(t.title ? `${t.title} (${t.task_url})` : t.task_url);
    }
  }
  return result;
}
