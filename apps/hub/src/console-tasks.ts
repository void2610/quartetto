import {
  ARTIFACTS_PAGE_SIZE,
  ARTIFACT_GROUPS,
  ARTIFACT_GROUP_KINDS,
  type ArtifactGroup,
  HUMAN_ARTIFACT_KINDS,
  LEASE_CARD_ARTIFACTS,
  artifactGroupOf,
  artifactOwnTitle,
  isArtifactGroup,
} from "@quartetto/core/pure/artifact-view";
import {
  ALL_PROJECTS,
  type ConsoleArtifactBrief,
  type ConsoleArtifactItem,
  type ConsoleArtifactListItem,
  type ConsoleArtifactPage,
  type ConsoleArtifactQuery,
  type ConsoleFinishedTasksPage,
  type ConsoleLeaseItem,
  type ConsoleTaskDetail,
  type ConsoleTaskItem,
  type ConsoleTaskLastStart,
  type ConsoleTaskReport,
  type ConsoleTaskStart,
  FINISHED_TASKS_PAGE_SIZE,
  shownWorkerState,
} from "@quartetto/core/pure/console";
import { shownTaskTitle } from "@quartetto/core/pure/task-title";
import { DEFAULT_RUNNER_KIND } from "@quartetto/core/pure/worker-profile";
import { type EventRow, eventOut } from "./console-events.js";
import { UNFINISHED_TASK_STATUS, parseJson } from "./db/helpers.js";
import { notFound } from "./errors.js";
import { instructionsFor } from "./worker-instructions.js";

interface TaskRow {
  id: string;
  project_id: string | null;
  parent_id: string | null;
  title: string;
  status: string;
  notes: string;
  data: string;
  created_at: string;
  updated_at: string;
}

interface LeaseRow {
  id: string;
  agent_id?: string | null;
  host_id?: string | null;
  project_id: string;
  task_id: string | null;
  status: string;
  external_ref: string;
  acquired_at: string;
  updated_at: string;
  provider_id: string | null;
  instruction_closed: number;
  activity_text?: string | null;
  last_activity_at?: string | null;
}

const taskOut = (r: TaskRow): ConsoleTaskItem => {
  const data = parseJson<Record<string, unknown>>(r.data, {});
  return { ...r, title: shownTaskTitle(r.title, data.goal), data };
};

/** 人間向けの成果物の kind (定数なので SQL に直に書く) */
const HUMAN_KINDS_SQL = HUMAN_ARTIFACT_KINDS.map((k) => `'${k}'`).join(", ");

// data は PR の本文などで大きいので、題に使う title と message だけを取り出す
const ARTIFACT_BRIEF_COLUMNS = `a.id, a.task_id, a.lease_id, a.kind, a.ref, a.state, a.created_at,
  CASE WHEN json_valid(a.data) THEN json_extract(a.data, '$.title') END AS data_title,
  CASE WHEN json_valid(a.data) THEN json_extract(a.data, '$.message') END AS data_message`;

interface ArtifactBriefRow {
  id: string;
  task_id: string | null;
  lease_id: string | null;
  kind: string;
  ref: string;
  state: string | null;
  created_at: string;
  data_title: unknown;
  data_message: unknown;
}

const artifactBriefOut = (r: ArtifactBriefRow): ConsoleArtifactBrief => ({
  id: r.id,
  task_id: r.task_id,
  lease_id: r.lease_id,
  kind: r.kind,
  ref: r.ref,
  state: r.state,
  title: artifactOwnTitle({ title: r.data_title, message: r.data_message }),
  created_at: r.created_at,
});

/** ホームに出す最近完了したタスクの件数 */
const RECENT_FINISHED = 8;

// 一覧の行に要約の全文は要らないので、読める長さで切る
const LAST_START_COLUMNS = `s.task_id, s.status, s.reason, json_extract(s.input, '$.kind') AS kind,
  json_extract(s.result, '$.status') AS report_status,
  substr(json_extract(s.result, '$.summary'), 1, 400) AS summary`;

type LastStartRow = ConsoleTaskLastStart & { task_id: string };

export function taskQueries(db: D1Database) {
  const withLastStart = (rows: TaskRow[], starts: LastStartRow[]): ConsoleTaskItem[] => {
    const last = new Map(starts.map(({ task_id, ...start }) => [task_id, start]));
    return rows.map((row) => {
      const start = last.get(row.id);
      return { ...taskOut(row), ...(start ? { last_start: start } : {}) };
    });
  };

  // 終わったタスクは依頼文とメモを落として返す (一覧には報告の要約だけを出す)
  const finishedOut = async (rows: TaskRow[]): Promise<ConsoleTaskItem[]> => {
    if (!rows.length) return [];
    const { results } = await db
      .prepare(
        `SELECT ${LAST_START_COLUMNS} FROM json_each(?) j JOIN worker_starts s ON s.request_id = (
           SELECT request_id FROM worker_starts WHERE task_id = j.value ORDER BY created_at DESC LIMIT 1)`,
      )
      .bind(JSON.stringify(rows.map((r) => r.id)))
      .all<LastStartRow>();
    return withLastStart(rows, results).map((task) => ({ ...task, data: {}, notes: "" }));
  };

  const recentFinished = async (): Promise<ConsoleTaskItem[]> => {
    const { results } = await db
      .prepare("SELECT * FROM tasks WHERE status = 'done' ORDER BY updated_at DESC LIMIT ?")
      .bind(RECENT_FINISHED)
      .all<TaskRow>();
    return finishedOut(results);
  };

  const tasks = async (): Promise<ConsoleTaskItem[]> => {
    // FIX-61 (16): active な lease のタスクは状態にかかわらず入れる。
    // 完了したタスクが lease の行で題名ではなく id で出てしまうのを防ぐ
    const [{ results }, starts] = await Promise.all([
      db
        .prepare(
          `SELECT * FROM tasks WHERE (${UNFINISHED_TASK_STATUS} OR id IN (SELECT task_id FROM leases WHERE status = 'active' AND task_id IS NOT NULL)) ORDER BY +updated_at DESC`,
        )
        .all<TaskRow>(),
      db
        .prepare(
          `SELECT ${LAST_START_COLUMNS} FROM tasks t JOIN worker_starts s ON s.request_id = (
             SELECT request_id FROM worker_starts WHERE task_id = t.id ORDER BY created_at DESC LIMIT 1)
           WHERE t.status IN ('open', 'interrupted')`,
        )
        .all<LastStartRow>(),
    ]);
    return withLastStart(results, starts.results);
  };

  // 終わったタスク: snapshot には入れず、一覧を開いたときにだけ引く。
  // done / cancelled を updated_at の新しい順に、limit / offset で1ページずつ返す。
  // limit = 0 は件数 (total) だけが要るときで、行は返さない (見出しの先読み用)
  const finishedTasks = async (
    projectId: string | null,
    limit = FINISHED_TASKS_PAGE_SIZE,
    offset = 0,
  ): Promise<ConsoleFinishedTasksPage> => {
    const pageSize = Number.isFinite(limit)
      ? Math.max(0, Math.min(Math.floor(limit), 100))
      : FINISHED_TASKS_PAGE_SIZE;
    const pageOffset = Math.max(0, Math.floor(offset) || 0);
    const all = projectId === ALL_PROJECTS;
    const project = all
      ? ""
      : projectId === null
        ? "project_id IS NULL AND "
        : "project_id = ? AND ";
    const finished = "status IN ('done', 'cancelled')";
    const binds = all || projectId === null ? [] : [projectId];
    const [countRow, { results }] = await Promise.all([
      db
        .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${project}${finished}`)
        .bind(...binds)
        .first<{ n: number }>(),
      db
        // すべてを読むときに状態の索引を選ぶと全件を並べ直すので、+ で外して新しい順の索引で先頭だけを読む
        .prepare(
          `SELECT * FROM tasks WHERE ${project}${all ? "+" : ""}${finished} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...binds, pageSize, pageOffset)
        .all<TaskRow>(),
    ]);
    return {
      tasks: await finishedOut(results),
      total: countRow?.n ?? 0,
      limit: pageSize,
      offset: pageOffset,
    };
  };

  // 検索のパレット用: GET /v1/tasks?q= と同じく題名の部分一致で探す (全状態が対象)
  const searchTasks = async (q: string): Promise<ConsoleTaskItem[]> => {
    const query = q.trim();
    if (!query) return [];
    const { results } = await db
      .prepare("SELECT * FROM tasks WHERE title LIKE ? ORDER BY updated_at DESC LIMIT 20")
      .bind(`%${query}%`)
      .all<TaskRow>();
    return results.map(taskOut);
  };

  type LeaseEvent = { payload: string; created_at: string };

  const leaseOutWith = (r: LeaseRow, ev: LeaseEvent | undefined): ConsoleLeaseItem => {
    const payload = ev ? parseJson<Record<string, unknown>>(ev.payload, {}) : {};
    return {
      id: r.id,
      agent_id: r.agent_id ?? null,
      host_id: r.host_id ?? null,
      project_id: r.project_id,
      task_id: r.task_id,
      status: r.status,
      external_ref: parseJson(r.external_ref, {}),
      acquired_at: r.acquired_at,
      updated_at: r.updated_at,
      provider_id: r.provider_id ?? null,
      instruction_closed: r.instruction_closed !== 0,
      latest_worker_status:
        typeof payload.state === "string"
          ? shownWorkerState(
              payload.state,
              typeof payload.report_status === "string" ? payload.report_status : null,
            )
          : null,
      latest_worker_status_at: ev?.created_at ?? null,
      activity_text: r.activity_text ?? null,
      last_activity_at: r.last_activity_at ?? null,
    };
  };

  // N+1 と D1 の値の数の上限を避けて id を JSON の1値で渡し、lease ごとに MAX(seq) の1行だけを索引で読む
  const latestStatusByLease = async (ids: string[]): Promise<Map<string, LeaseEvent>> => {
    const map = new Map<string, LeaseEvent>();
    if (ids.length === 0) return map;
    const { results } = await db
      .prepare(
        `SELECT lease_id, payload, created_at FROM events WHERE type='worker.status' AND seq IN (
           SELECT (SELECT MAX(seq) FROM events WHERE lease_id = l.value AND type IN ('worker.status','lease.acquired'))
           FROM json_each(?) l)`,
      )
      .bind(JSON.stringify(ids))
      .all<{ lease_id: string; payload: string; created_at: string }>();
    for (const row of results) map.set(row.lease_id, row);
    return map;
  };

  const leasesOut = async (rows: LeaseRow[]): Promise<ConsoleLeaseItem[]> => {
    const latest = await latestStatusByLease(rows.map((r) => r.id));
    return rows.map((r) => leaseOutWith(r, latest.get(r.id)));
  };

  const leasesFor = async (where: string, ...binds: string[]): Promise<ConsoleLeaseItem[]> => {
    const { results } = await db
      .prepare(`SELECT * FROM leases WHERE ${where} ORDER BY acquired_at`)
      .bind(...binds)
      .all<LeaseRow>();
    return leasesOut(results);
  };

  // 作業カードの成果物: タスクごとの人間向けの成果物を artifacts_task の索引で読み、先頭と総数に分ける。
  // kind の索引を選ぶと人間向けの成果物をすべて読むので、+ で kind の索引を外す
  const artifactBriefsByTask = async (
    taskIds: string[],
  ): Promise<Map<string, ConsoleArtifactBrief[]>> => {
    const map = new Map<string, ConsoleArtifactBrief[]>();
    if (taskIds.length === 0) return map;
    const { results } = await db
      .prepare(
        `SELECT ${ARTIFACT_BRIEF_COLUMNS} FROM artifacts a
         WHERE a.task_id IN (SELECT value FROM json_each(?)) AND +a.kind IN (${HUMAN_KINDS_SQL})
         ORDER BY a.created_at DESC, a.id DESC`,
      )
      .bind(JSON.stringify(taskIds))
      .all<ArtifactBriefRow>();
    for (const row of results) {
      if (!row.task_id) continue;
      const list = map.get(row.task_id) ?? [];
      list.push(artifactBriefOut(row));
      map.set(row.task_id, list);
    }
    return map;
  };

  const leases = async (): Promise<ConsoleLeaseItem[]> => {
    const { results } = await db
      .prepare(`SELECT * FROM leases WHERE status = 'active' ORDER BY acquired_at`)
      .all<LeaseRow>();
    const taskIds = [...new Set(results.flatMap((r) => (r.task_id ? [r.task_id] : [])))];
    const [items, briefs, held] = await Promise.all([
      leasesOut(results),
      artifactBriefsByTask(taskIds),
      // 人が一時停止させた担当は、問いかけではないので含めない
      db
        .prepare(
          `SELECT lease_id, reason, json_extract(result, '$.approval_waiting') AS approval FROM worker_starts
           WHERE status = 'held' AND control IS NULL AND reason IS NOT NULL
             AND json_extract(result, '$.state') = 'needs_input'
             AND json_extract(result, '$.interrupted') IS NOT 1`,
        )
        .all<{ lease_id: string; reason: string; approval: number | null }>(),
    ]);
    const asking = new Map(
      held.results.map((r) => [
        r.lease_id,
        { kind: r.approval ? ("approval" as const) : ("input" as const), text: r.reason },
      ]),
    );
    return items.map((item) => {
      const all = item.task_id ? (briefs.get(item.task_id) ?? []) : [];
      const ask = asking.get(item.id);
      return {
        ...item,
        ...(ask ? { asking: ask } : {}),
        artifacts: all.slice(0, LEASE_CARD_ARTIFACTS),
        artifact_total: all.length,
      };
    });
  };

  // 成果物の画面: まとまりの kind で絞り、作った順の新しい順に1ページ。件数は最初のページだけ数える
  const artifacts = async (query: ConsoleArtifactQuery): Promise<ConsoleArtifactPage> => {
    const group: ArtifactGroup = isArtifactGroup(query?.group) ? query.group : "report";
    const kinds = ARTIFACT_GROUP_KINDS[group];
    const rawLimit = Number(query?.limit ?? ARTIFACTS_PAGE_SIZE);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(Math.floor(rawLimit), 100))
      : ARTIFACTS_PAGE_SIZE;
    const projectId =
      typeof query?.project_id === "string" && query.project_id.length > 0
        ? query.project_id
        : null;
    const cursor =
      query?.cursor &&
      typeof query.cursor.created_at === "string" &&
      typeof query.cursor.id === "string"
        ? query.cursor
        : null;
    const conditions = [`a.kind IN (${kinds.map(() => "?").join(", ")})`];
    const binds: unknown[] = [...kinds];
    if (projectId) {
      conditions.push("COALESCE(t.project_id, l.project_id) = ?");
      binds.push(projectId);
    }
    if (cursor) {
      conditions.push("(a.created_at < ? OR (a.created_at = ? AND a.id < ?))");
      binds.push(cursor.created_at, cursor.created_at, cursor.id);
    }
    // プロジェクトで絞らないときは、先にページの行だけを選んでから結ぶ (結ぶ読み取りをページの行数に抑える)
    const page = projectId
      ? `SELECT a.* FROM artifacts a
         LEFT JOIN tasks t ON t.id = a.task_id
         LEFT JOIN leases l ON l.id = a.lease_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY a.created_at DESC, a.id DESC LIMIT ?`
      : `SELECT a.* FROM artifacts a WHERE ${conditions.join(" AND ")}
         ORDER BY a.created_at DESC, a.id DESC LIMIT ?`;
    const listStmt = db
      .prepare(
        `SELECT ${ARTIFACT_BRIEF_COLUMNS}, t.title AS task_title,
           COALESCE(t.project_id, l.project_id) AS project_id, ag.name AS agent_name
         FROM (${page}) a
         LEFT JOIN tasks t ON t.id = a.task_id
         LEFT JOIN leases l ON l.id = a.lease_id
         LEFT JOIN agents ag ON ag.id = l.agent_id
         ORDER BY a.created_at DESC, a.id DESC`,
      )
      .bind(...binds, limit + 1);
    const countStmt = cursor
      ? null
      : projectId
        ? db
            .prepare(
              `SELECT a.kind AS kind, COUNT(*) AS n FROM artifacts a
               LEFT JOIN tasks t ON t.id = a.task_id
               LEFT JOIN leases l ON l.id = a.lease_id
               WHERE a.kind IN (${HUMAN_KINDS_SQL}) AND COALESCE(t.project_id, l.project_id) = ?
               GROUP BY a.kind`,
            )
            .bind(projectId)
        : db.prepare(
            `SELECT kind, COUNT(*) AS n FROM artifacts WHERE kind IN (${HUMAN_KINDS_SQL}) GROUP BY kind`,
          );
    const [{ results }, countResult] = await Promise.all([
      listStmt.all<
        ArtifactBriefRow & {
          task_title: string | null;
          project_id: string | null;
          agent_name: string | null;
        }
      >(),
      countStmt ? countStmt.all<{ kind: string; n: number }>() : Promise.resolve(null),
    ]);
    const rows = results.slice(0, limit);
    const items: ConsoleArtifactListItem[] = rows.map((r) => ({
      ...artifactBriefOut(r),
      task_title: r.task_title ?? null,
      project_id: r.project_id ?? null,
      agent_name: r.agent_name ?? null,
    }));
    let counts: Record<ArtifactGroup, number> | null = null;
    if (countResult) {
      counts = Object.fromEntries(ARTIFACT_GROUPS.map((g) => [g, 0])) as Record<
        ArtifactGroup,
        number
      >;
      for (const c of countResult.results) {
        const g = artifactGroupOf(c.kind);
        if (g) counts[g] += c.n;
      }
    }
    const last = rows.at(-1);
    return {
      items,
      counts,
      next_cursor:
        results.length > limit && last ? { created_at: last.created_at, id: last.id } : null,
    };
  };

  const task = async (id: string): Promise<ConsoleTaskDetail> => {
    const record = await db
      .prepare(`SELECT t.*, s.status AS start_status, s.lease_id AS start_lease,
      json_extract(s.input,'$.kind') AS start_kind,
      CASE WHEN s.status='queued' THEN s.reason END AS wait_reason
      FROM tasks t LEFT JOIN worker_starts s ON s.rowid=(
        SELECT rowid FROM worker_starts WHERE task_id=t.id ORDER BY created_at DESC,rowid DESC LIMIT 1
      ) AND s.status IN ('queued','starting','failed')
      WHERE t.id=?`)
      .bind(id)
      .first<
        TaskRow & {
          start_status: ConsoleTaskStart["status"] | null;
          start_lease: string | null;
          start_kind: string | null;
          wait_reason: string | null;
        }
      >();
    if (!record) throw notFound("task");
    const { start_status, start_lease, start_kind, wait_reason, ...row } = record;
    // FIX-60: 本体が引けたら、残りは並べて引く
    const [instructions, taskLeases, { results: artifactRows }, { results: eventRows }, report] =
      await Promise.all([
        instructionsFor(db, { task_id: id }),
        // 別のタスクの lease の続きで作った PR も、成果物の lease_id でこのタスクの担当に数える
        leasesFor(
          "task_id = ? OR id IN (SELECT lease_id FROM artifacts WHERE task_id = ? AND lease_id IS NOT NULL)",
          id,
          id,
        ),
        db
          .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY updated_at DESC")
          .bind(id)
          .all<{
            id: string;
            task_id: string | null;
            lease_id: string | null;
            kind: string;
            ref: string;
            state: string | null;
            data: string;
            created_at: string;
            updated_at: string;
          }>(),
        db
          .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT 30")
          .bind(id)
          .all<EventRow>(),
        db
          .prepare(
            `SELECT json_extract(result, '$.status') AS status, json_extract(result, '$.summary') AS summary,
               updated_at AS reported_at FROM worker_starts
             WHERE task_id = ? AND json_extract(result, '$.summary') <> '' ORDER BY created_at DESC LIMIT 1`,
          )
          .bind(id)
          .first<ConsoleTaskReport>(),
      ]);
    const artifacts: ConsoleArtifactItem[] = artifactRows.map((r) => ({
      ...r,
      data: parseJson(r.data, {}),
    }));
    // 同じタスクの再実行後に、前の起動失敗を現在の状態として表示しない。
    const latest = taskLeases.filter((lease) => lease.task_id === id).at(-1);
    const start =
      start_status && (start_status !== "failed" || latest?.id === start_lease)
        ? {
            status: start_status,
            kind: start_kind ?? DEFAULT_RUNNER_KIND,
            reason: wait_reason?.startsWith("no_") ? "requirements_unmet" : wait_reason,
          }
        : undefined;
    return {
      task: taskOut(row),
      ...(start ? { start } : {}),
      ...(report ? { report } : {}),
      instructions,
      leases: taskLeases,
      artifacts,
      events: eventRows.map(eventOut),
    };
  };

  return { tasks, recentFinished, finishedTasks, searchTasks, leasesFor, leases, artifacts, task };
}
