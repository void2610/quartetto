import { type AgendaStaleRef, staleAgendaNote } from "./agenda-stale.js";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { isOrganizerAgenda } from "./organizer.js";
import { reportKeyOf } from "./report-seen.js";
import { state } from "./state.js";
import type { SummaryShape } from "./ui.js";
import { followupIsDue, unprocessedRequestLines } from "./utterances.js";
import type { ActiveLease, WakeDeps } from "./wake-context.js";
import {
  dropQueuedWorkerState,
  enqueue,
  flushWake,
  registerRestartRefresher,
} from "./wake-queue.js";
import {
  reportDeliverables,
  reportLeaseActivity,
  reportPublishedArtifacts,
} from "./wake-reports.js";
import {
  WAKE_ATTENTION_STATES,
  enqueueWorkerState,
  restartedSince,
  workerStateDetail,
} from "./wake-worker-state.js";

/** 起動し直しの起こしに載せる記憶の索引の上限 (conductor-memory 3.5)。本文は検索で引く前提で1件を短く切る */
export const MEMORY_INDEX_MAX_ITEMS = 30;

export const MEMORY_INDEX_MAX_CHARS = 1600;

export const MEMORY_INDEX_LINE_CHARS = 80;

export function memoryIndexLines(
  items: readonly { id: string; kind: string; scope: string; content: string }[],
): string[] {
  const out: string[] = [];
  let used = 0;
  for (const m of items) {
    const body =
      m.content.length > MEMORY_INDEX_LINE_CHARS
        ? `${m.content.slice(0, MEMORY_INDEX_LINE_CHARS)}…`
        : m.content;
    const line = `  - [${m.kind}] ${m.id} (${m.scope}) ${body}`;
    if (out.length >= MEMORY_INDEX_MAX_ITEMS || used + line.length > MEMORY_INDEX_MAX_CHARS) break;
    out.push(line);
    used += line.length;
  }
  const dropped = items.length - out.length;
  if (dropped > 0) out.push(`  - (ほか ${dropped} 件は索引の上限で省略)`);
  return out;
}

/** 続きを進めるための知らせ: 見出し・作業コピー・動いている lease・期限の来た agenda・記憶の索引・未処理の依頼・直近の成果物。
 * after-restart.md は廃止した (conductor-memory 3.2)。起動し直しの前に残すことは agenda と journal でまかなう */
export async function resumeLines(
  caps: Caps,
  hubUrl: string,
  header: string,
  options: { afterRestart?: boolean } = {},
): Promise<{
  lines: string[];
  leases: ActiveLease[];
  afterRestart: { path: string; text: string } | null;
}> {
  void options;
  const fetch = caps.fetch;
  const leasesOut = (await hubGet(fetch, hubUrl, "/v1/leases", { status: "active" }).catch(() => ({
    items: [] as ActiveLease[],
  }))) as { items?: ActiveLease[] };
  const summary = (await hubGet(fetch, hubUrl, "/v1/summary").catch(
    () => null,
  )) as SummaryShape | null;
  const leases = leasesOut.items ?? [];
  const due = summary?.agenda?.due ?? [];
  const nameById = new Map<string, string>();
  if (leases.length > 0) {
    const execOut = (await hubGet(fetch, hubUrl, "/v1/agents").catch(() => ({
      items: [] as { id: string; name?: string }[],
    }))) as { items?: { id: string; name?: string }[] };
    for (const e of execOut.items ?? []) if (e.name) nameById.set(e.id, e.name);
  }
  const lines = [header];
  const unreadable = await unreadableRoot(caps);
  if (unreadable) {
    lines.push(
      `  - 作業コピー ${unreadable} を読めません（claude の本体が入れ替わって macOS の書類フォルダの許可が外れた恐れ）`,
    );
  }
  for (const lease of leases) {
    let title = "";
    if (lease.task_id) {
      const task = (await hubGet(fetch, hubUrl, `/v1/tasks/${lease.task_id}`).catch(
        () => null,
      )) as { title?: string } | null;
      title = task?.title ?? "";
    }
    const name = nameById.get(lease.agent_id) ?? lease.agent_id;
    const agent = lease.host_id ? `${name}・${lease.host_id}` : name;
    lines.push(`  - lease ${lease.id}（${agent}）${title ? `: ${title}` : ""}`);
  }
  for (const d of due) {
    const note = staleAgendaNote(d.stale_refs);
    lines.push(`  - agenda: ${d.content}${note ? `\n    ${note}` : ""}`);
  }
  const memOut = (await hubGet(fetch, hubUrl, "/v1/memories", { status: "active" }).catch(() => ({
    items: [] as { id: string; kind: string; scope: string; content: string }[],
  }))) as { items?: { id: string; kind: string; scope: string; content: string }[] };
  const memLines = memoryIndexLines(memOut.items ?? []);
  if (memLines.length) lines.push("  記憶の索引（本文は qt_memory_search で引く）：", ...memLines);
  // 未処理の依頼: 1件1行で、本文の先頭80字と agenda の ID を並べ、同じ依頼は二重に出さない
  type AgendaItem = {
    id: string;
    kind: string;
    content: string;
    ref: string | null;
    due_at?: string | null;
    stale_refs?: AgendaStaleRef[];
  };
  const agendaOut = (await hubGet(fetch, hubUrl, "/v1/agenda", { status: "open" }).catch(() => ({
    items: [] as AgendaItem[],
  }))) as { items?: AgendaItem[] };
  const followups = (agendaOut.items ?? []).filter(
    (a) => a.kind === "followup" && followupIsDue(a, Date.now()) && !isOrganizerAgenda(a),
  );
  const requestLines = unprocessedRequestLines(
    followups.map((a) => ({
      utteranceId: a.ref,
      agendaId: a.id,
      text: a.content,
      staleRefs: a.stale_refs,
    })),
  );
  if (requestLines.length) {
    lines.push(`  未処理の依頼 (${requestLines.length}件)：`);
    for (const line of requestLines) lines.push(`  - ${line}`);
  }
  // 直近の成果物 (最大10件)
  const artOut = (await hubGet(fetch, hubUrl, "/v1/artifacts", { limit: "10" }).catch(() => ({
    items: [] as { kind: string; ref: string }[],
  }))) as { items?: { kind: string; ref: string }[] };
  if ((artOut.items ?? []).length) {
    lines.push("  直近の成果物：");
    for (const a of artOut.items ?? []) lines.push(`  - [${a.kind}] ${a.ref}`);
  }
  return { lines, leases, afterRestart: null };
}

/** WK-09: 起動し直したら必ず1回起こす (起こさないと、起動し直す前に約束した確かめ等が誰にも拾われない) */
export async function wakeOnSessionStart(
  caps: Caps,
  hubUrl: string,
  deps: WakeDeps = {},
): Promise<boolean> {
  const restartText = async (): Promise<string> => {
    const { lines } = await resumeLines(caps, hubUrl, "起動し直しました。続きを進めてください");
    // 控えの Windows の台が Conductor の台から引き継いで起きたときに、どこで起きたかを伝える
    const self = caps.selfHost ? await caps.selfHost().catch(() => null) : null;
    const host = self?.relayHost ?? self?.hostname;
    if (host) lines.splice(1, 0, `  この Conductor は ${host} で動いています`);
    return lines.join("\n");
  };
  registerRestartRefresher(async () => restartText());
  // FIX-68: 起動直後は見回りがまだ回っていないので、ブリーフの前に Worker の状態をその場で取る。
  // 一覧の文は status を引き終えてから作る (引いている間に閉じた lease を載せない)
  if (deps.getExecStatus) {
    const leasesOut = (await hubGet(caps.fetch, hubUrl, "/v1/leases", {
      status: "active",
    }).catch(() => ({ items: [] as ActiveLease[] }))) as { items?: ActiveLease[] };
    for (const lease of leasesOut.items ?? []) {
      const status = await deps.getExecStatus(lease).catch(() => null);
      if (status) {
        const prev = state.execStatusCache[lease.id];
        state.execStatusCache = {
          ...state.execStatusCache,
          [lease.id]: {
            ...prev,
            state: status.state,
            since: prev?.since ?? restartedSince(status),
            lastActivityAt: status.last_activity_at ?? prev?.lastActivityAt,
            reportKey: reportKeyOf(status.report) ?? prev?.reportKey,
            observedAt: Date.now(),
            epoch: state.leaseEpoch[lease.id] ?? 0,
          },
        };
        if (WAKE_ATTENTION_STATES.includes(status.state)) {
          enqueueWorkerState(
            lease.id,
            `${lease.id}（${lease.agent_id}）`,
            status.state,
            workerStateDetail(status, lease.agent_id),
            Date.now(),
            {
              reportKey: status.state === "finished" ? reportKeyOf(status.report) : undefined,
              // 起動直後の同じカードを見回りでもう一度起こさないため、見回りと同じ鍵を渡す
              approvalKey: status.approval_waiting
                ? `${status.permission_chat_title ?? ""}\n${status.permission_request ?? ""}`
                : undefined,
            },
          );
        } else {
          dropQueuedWorkerState(lease.id);
        }
        await reportLeaseActivity(caps, hubUrl, lease.id, status, new Date());
        await reportPublishedArtifacts(caps, hubUrl, lease, status.published_artifacts);
        if (status.state === "finished" && status.report?.status === "done") {
          await reportDeliverables(caps, hubUrl, lease, status.report);
        }
      }
    }
  }
  const now = Date.now();
  enqueue(
    {
      kind: "restart",
      ref: "session",
      action: "start",
      category: "attention",
      text: await restartText(),
      refresh: "restart",
    },
    now,
  );
  state.wakeQueue.fullBriefNext = true;
  await flushWake(caps, hubUrl, { now, trigger: "restart" });
  return true;
}

/** 作業コピーの root が読めなければその root を返す */
async function unreadableRoot(caps: Caps): Promise<string | null> {
  const root = caps.sessionRoot?.() ?? null;
  if (!root) return null;
  try {
    await caps.fsRead(`${root}/package.json`);
    return null;
  } catch {
    return root;
  }
}
