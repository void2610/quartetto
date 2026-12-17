// Console の RPC の本体 (15節, CN-03, CN-05, CN-06)。
// ConsoleApi (WorkerEntrypoint) はこれへの薄いラッパーで、テストはこの関数群を直接使う。
import {
  type ConductorWakeStats,
  type ConsoleApiShape,
  type ConsoleAttachmentData,
  type ConsoleConversationCursor,
  type ConsoleEventItem,
  type ConsolePrItem,
  type ConsoleSnapshot,
  jstDayStart,
} from "@quartetto/core/pure/console";
import { GUARD_EVENT } from "@quartetto/core/pure/guard-rules";
import type { RunnerConsole } from "@quartetto/core/pure/runner-setup";
import type { SummaryResponse } from "@quartetto/core/pure/summary";
import { getConsoleAttachment } from "./attachments.js";
import { listDevices } from "./connection-keys.js";
import { agendaQueries } from "./console-agenda.js";
import {
  getConductorState,
  getConversation,
  getConversationBefore,
  messageActions,
} from "./console-conversation.js";
import { type EventRow, eventOut } from "./console-events.js";
import { memoryActions } from "./console-memory.js";
import { resourceQueries } from "./console-resources.js";
import { settingsActions } from "./console-settings.js";
import { taskQueries } from "./console-tasks.js";
import { addEvent } from "./db/helpers.js";
import type { Env } from "./env.js";
import { buildSummary } from "./routes/system.js";
import { getTask } from "./routes/tasks.js";
import { syncHumanWait } from "./task-state.js";
import { enqueueInstruction } from "./worker-instructions.js";
export {
  attachmentMetasFor,
  base64ToBytes,
  bytesToBase64,
  decodeAttachments,
  getConsoleAttachment,
  insertAttachments,
} from "./attachments.js";
export {
  consoleMessageOut,
  consoleReplyOut,
  conductorStateOut,
  getConversation,
  getConversationBefore,
  getConductorState,
  type ConsoleReplyCreateInput,
  addConsoleReply,
  finalizeConsoleReply,
  addConsoleChatMessage,
  putConductorState,
  listConsoleMessages,
  getConsoleMessage,
  pickConsoleMessage,
  markConsoleMessageDelivered,
  markConsoleMessageDeliveryFailed,
} from "./console-conversation.js";

/** 中継エージェントの接続の有無 (CN-23)。RelayHub には聞かず D1 の relay_agent_status を読む */
/** 起動・終了ボタンの頼み。中継の口が無い環境では渡さない */
export type ConductorPowerFn = ConsoleApiShape["conductorPower"];

interface ConsoleOptions {
  runners?: string[] | (() => Promise<import("./runner-hosts.js").RunnerSelection>);
  notifyInbox?: () => Promise<void>;
  waitInbox?: (timeoutMs: number) => Promise<boolean>;
  conductorPower?: ConductorPowerFn;
  scheduleTaskEvent?: Env["scheduleTaskEvent"];
}

// 録画は D1 ではなく MediaStore にあるので、ConsoleApi が直に引く
export function createConsoleService(
  db: D1Database,
  {
    runners = [],
    notifyInbox,
    waitInbox,
    scheduleTaskEvent,
    conductorPower = async () => ({
      ok: false as const,
      error: "中継の口 (RELAY_HUB) がありません",
    }),
  }: ConsoleOptions = {},
): Omit<ConsoleApiShape, "media" | keyof RunnerConsole> {
  const summary = (): Promise<SummaryResponse> => buildSummary(db);

  const { agenda, decidedAgenda, agendaList, changeAgenda, agendaOpenCount } = agendaQueries(
    db,
    notifyInbox,
  );
  const { tasks, finishedTasks, searchTasks, leasesFor, leases, artifacts, task } = taskQueries(db);
  const { projects, pools, hosts, agents, providers, agent, host } = resourceQueries(db, leasesFor);
  const { postMessage, unanswer } = messageActions(db, notifyInbox, scheduleTaskEvent);
  const {
    updateProjectLabel,
    reorderProjects,
    setProjectHidden,
    updateAgentSettings,
    updateHostSettings,
    updateProviderSettings,
    reorderAgents,
    reorderHosts,
    reorderProviders,
  } = settingsActions(db, notifyInbox);
  const {
    memoryReviewCount,
    memoryData,
    runDreaming,
    updateOrganizerSettings,
    answerReview,
    memoryInstruction,
    addMemory,
    deleteMemory,
  } = memoryActions(db, runners, notifyInbox);
  const prs = async (): Promise<ConsolePrItem[]> => {
    // COALESCE(state, 'open') NOT IN ('merged', 'closed') と同じ意味を、artifacts_kind_state の範囲の OR で書く
    const { results } = await db
      .prepare(
        `SELECT a.id, a.ref, a.state, a.task_id, a.lease_id, a.updated_at, t.title AS task_title,
                COALESCE(json_extract(a.data, '$.project_id'), t.project_id) AS project_id,
                COALESCE(pa.repo, p.repo) AS project_repo,
                json_extract(a.data, '$.title') AS title, json_extract(a.data, '$.url') AS url,
                json_extract(a.data, '$.draft') AS draft, json_extract(a.data, '$.ci') AS ci
         FROM artifacts a
         LEFT JOIN tasks t ON t.id = a.task_id
         LEFT JOIN projects p ON p.id = t.project_id
         LEFT JOIN projects pa ON pa.id = json_extract(a.data, '$.project_id')
         WHERE (a.kind = 'pr' AND a.state IS NULL) OR (a.kind = 'pr' AND a.state < 'closed')
           OR (a.kind = 'pr' AND a.state > 'closed' AND a.state < 'merged')
           OR (a.kind = 'pr' AND a.state > 'merged')
         ORDER BY +a.updated_at DESC`,
      )
      .all<Omit<ConsolePrItem, "draft"> & { draft: number | null }>();
    // 作業パネルのレビュー待ちは開いている PR をすべて並べる。json_extract の真偽は 1 / 0 で返る
    return results.map((r) => ({
      ...r,
      title: r.title || null,
      url: r.url || null,
      draft: r.draft === 1,
      ci: r.ci ?? null,
    }));
  };

  const events = async (): Promise<ConsoleEventItem[]> => {
    const { results } = await db
      .prepare(
        "SELECT * FROM events WHERE type NOT IN ('conductor.wake', ?) ORDER BY seq DESC LIMIT 30",
      )
      .bind(GUARD_EVENT)
      .all<EventRow>();
    return results.map(eventOut);
  };

  const conductorWakes = async (): Promise<ConductorWakeStats> => {
    const since = jstDayStart(new Date());
    const row = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE type = 'conductor.wake' AND created_at >= ? AND json_extract(payload, '$.route') = 'submit'",
      )
      .bind(since)
      .first<{ n: number }>();
    return { today: row?.n ?? 0, since };
  };

  const attachment = async (id: string): Promise<ConsoleAttachmentData | null> =>
    getConsoleAttachment(db, id);

  // CN-25: Console の長い待ち受け。最大25秒で空 (false) を返す
  const waitForChange = async (timeoutMs: number): Promise<boolean> => {
    if (!waitInbox) return false;
    const clamped = Math.max(0, Math.min(Math.floor(timeoutMs) || 0, 25_000));
    if (clamped <= 0) return false;
    return waitInbox(clamped);
  };

  // PATCH /v1/tasks/:id の取り消しと同じ直し。出来事を残し、状態は状態機械で決め直す
  const cancelTask = async (id: string): Promise<{ ok: boolean }> => {
    const task = await getTask(db, id);
    if (task.status !== "cancelled") {
      await addEvent(db, { taskId: task.id }, "task.cancelled", {});
      await syncHumanWait({ DB: db, scheduleTaskEvent }, task.id);
    }
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // FIX-60: 12個の問い合わせを1つずつ順に待つと本番で数秒かかる。全て並べて引く
  const snapshot = async (): Promise<ConsoleSnapshot> => {
    const [
      summaryR,
      agendaR,
      decidedR,
      tasksR,
      leasesR,
      prsR,
      eventsR,
      conversationR,
      conductorR,
      projectsR,
      poolsR,
      agentsR,
      hostsR,
      providersR,
      wakesR,
      memoryReviewR,
      agendaOpenCountR,
    ] = await Promise.all([
      summary(),
      agenda(),
      decidedAgenda(),
      tasks(),
      leases(),
      prs(),
      events(),
      getConversation(db),
      getConductorState(db),
      projects(),
      pools(),
      agents(),
      hosts(),
      providers(),
      conductorWakes(),
      memoryReviewCount(),
      agendaOpenCount(),
    ]);
    return {
      summary: summaryR,
      agenda: agendaR,
      decided_agenda: decidedR,
      tasks: tasksR,
      leases: leasesR,
      prs: prsR,
      events: eventsR,
      conversation: conversationR,
      conductor: conductorR,
      projects: projectsR,
      pools: poolsR,
      agents: agentsR,
      hosts: hostsR,
      providers: providersR,
      conductor_wakes: wakesR,
      memory_review_count: memoryReviewR,
      agenda_open_count: agendaOpenCountR,
    };
  };

  return {
    summary,
    agenda,
    agendaList,
    changeAgenda,
    tasks,
    finishedTasks,
    leases,
    prs,
    events,
    projects,
    pools,
    agents,
    hosts,
    connectionKeys: () => listDevices(db),
    providers,
    task,
    async submitWorkerInstruction(input) {
      const item = await enqueueInstruction(db, input);
      if (notifyInbox) await notifyInbox().catch(() => undefined);
      return item;
    },
    agent,
    host,
    searchTasks,
    snapshot,
    conversationBefore: (before: ConsoleConversationCursor, limit: number) =>
      getConversationBefore(db, before, limit),
    postMessage,
    unanswer,
    updateProjectLabel,
    reorderProjects,
    setProjectHidden,
    reorderAgents,
    reorderHosts,
    reorderProviders,
    updateAgentSettings,
    updateHostSettings,
    updateProviderSettings,
    attachment,
    waitForChange,
    memoryData,
    runDreaming,
    updateOrganizerSettings,
    answerMemoryReview: answerReview,
    memoryInstruction,
    addMemory,
    deleteMemory,
    cancelTask,
    conductorPower,
    artifacts,
  };
}
