// Console の RPC の本体 (15節, CN-03, CN-05, CN-06)。
// ConsoleApi (WorkerEntrypoint) はこれへの薄いラッパーで、テストはこの関数群を直接使う。
import type {
  ConsoleApiShape,
  ConsoleEventItem,
  ConsolePrItem,
  ConsoleSnapshot,
} from "@quartetto/core/pure/console";
import type { ProjectConsole } from "@quartetto/core/pure/project-setup";
import type { RunnerConsole, RunnerDevice } from "@quartetto/core/pure/runner-setup";
import type { SummaryResponse } from "@quartetto/core/pure/summary";
import { listDevices } from "./connection-keys.js";
import { type EventRow, eventOut } from "./console-events.js";
import { resourceQueries } from "./console-resources.js";
import { settingsActions } from "./console-settings.js";
import { statusQueries } from "./console-status.js";
import { taskQueries } from "./console-tasks.js";
import { addEvent } from "./db/helpers.js";
import type { Env } from "./env.js";
import { buildSummary } from "./routes/system.js";
import { getTask } from "./routes/tasks.js";
import { recomputeTaskState } from "./task-state.js";
import { writeTask } from "./task-write.js";
import { enqueueInstruction } from "./worker-instructions.js";

interface ConsoleOptions {
  version?: string;
  runnerDevices?: () => Promise<RunnerDevice[]>;
  runners?: string[] | (() => Promise<import("./runner-hosts.js").RunnerSelection>);
  notifyInbox?: () => Promise<void>;
  waitInbox?: (timeoutMs: number) => Promise<boolean>;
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
    version,
    runnerDevices,
  }: ConsoleOptions = {},
): Omit<ConsoleApiShape, "media" | keyof RunnerConsole | keyof ProjectConsole> {
  const summary = (): Promise<SummaryResponse> => buildSummary(db);

  const { tasks, finishedTasks, searchTasks, leasesFor, leases, artifacts, task } = taskQueries(db);
  const resources = resourceQueries(db, leasesFor);
  const { projects, pools, hosts, agents, providers, agent, host } = resources;
  const { status, refusals } = statusQueries(db, resources, { version, runnerDevices });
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
      .prepare("SELECT * FROM events ORDER BY seq DESC LIMIT 30")
      .all<EventRow>();
    return results.map(eventOut);
  };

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
      await recomputeTaskState({ DB: db, scheduleTaskEvent }, task.id);
    }
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // FIX-60: 12個の問い合わせを1つずつ順に待つと本番で数秒かかる。全て並べて引く
  const snapshot = async (): Promise<ConsoleSnapshot> => {
    const [
      summaryR,
      tasksR,
      leasesR,
      prsR,
      eventsR,
      projectsR,
      poolsR,
      agentsR,
      hostsR,
      providersR,
    ] = await Promise.all([
      summary(),
      tasks(),
      leases(),
      prs(),
      events(),
      projects(),
      pools(),
      agents(),
      hosts(),
      providers(),
    ]);
    return {
      summary: summaryR,
      tasks: tasksR,
      leases: leasesR,
      prs: prsR,
      events: eventsR,
      projects: projectsR,
      pools: poolsR,
      agents: agentsR,
      hosts: hostsR,
      providers: providersR,
    };
  };

  return {
    summary,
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
    status,
    refusals,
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
    updateProjectLabel,
    reorderProjects,
    setProjectHidden,
    reorderAgents,
    reorderHosts,
    reorderProviders,
    updateAgentSettings,
    updateHostSettings,
    updateProviderSettings,
    waitForChange,
    async reopenTask(id, expectedUpdatedAt) {
      await writeTask({ DB: db }, (write) =>
        write({
          kind: "reopen-interrupted",
          id,
          expectedUpdatedAt,
          updatedAt: new Date().toISOString(),
        }),
      );
      if (notifyInbox) await notifyInbox().catch(() => undefined);
      return { ok: true };
    },
    cancelTask,
    artifacts,
  };
}
