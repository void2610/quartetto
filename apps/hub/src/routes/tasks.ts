// tasks (6.4, 6.8)。Hub は状態ラベルや中身を検証せず、形式だけを見る (H-09, T-01〜T-03)
import {
  generateId,
  taskCreateSchema,
  taskPatchSchema,
  validateHumanAction,
  validateTaskWaitingSummary,
} from "@quartetto/core";
import { Hono } from "hono";
import { addEvent, now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { recomputeTaskState, seedTaskStates } from "../task-state.js";

/** 状態は出来事から Hub が決める。直接変えられるのは取り消し (cancelled) と開き直し (open) だけ */
const DIRECT_STATUS_ERROR =
  "status: タスクの状態は出来事 (Worker の付け外し・PR・あなたへの頼み) から Hub が決める。直接変えられるのは取り消し (cancelled) と開き直し (open) だけ";

function assertDirectStatus(status: string | undefined, allowed: readonly string[]): void {
  if (status === undefined || allowed.includes(status)) return;
  throw new ApiError("validation_failed", DIRECT_STATUS_ERROR, { issues: [DIRECT_STATUS_ERROR] });
}

const waitingOnHuman = (data: Record<string, unknown> | null | undefined): boolean =>
  data?.waiting_on === "human";

/** CN-21: 判断待ち (waiting_on が human) のタスクは要約が無ければ 400 で拒む */
function assertWaitingSummary(data: Record<string, unknown>): void {
  const errors = validateTaskWaitingSummary({ data });
  if (errors.length > 0) {
    throw new ApiError("validation_failed", errors.join("; "), { issues: errors });
  }
}

/** あなた待ちに上げるときだけ、人間にしかできない理由を求め、おすすめのあるものを拒む (data を書き換える要求に限る) */
function assertHumanAction(data: Record<string, unknown> | undefined): void {
  if (data === undefined) return;
  const errors = validateHumanAction(data);
  if (errors.length > 0) {
    throw new ApiError("validation_failed", errors.join("; "), { issues: errors });
  }
}

export interface TaskRow {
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

export const taskOut = (r: TaskRow) => ({
  id: r.id,
  project_id: r.project_id,
  parent_id: r.parent_id,
  title: r.title,
  status: r.status,
  notes: r.notes,
  data: parseJson(r.data, {}),
  created_at: r.created_at,
  updated_at: r.updated_at,
});

export async function getTask(db: D1Database, id: string): Promise<TaskRow> {
  const row = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<TaskRow>();
  if (!row) throw notFound("task");
  return row;
}

async function assertRefExists(
  db: D1Database,
  table: "projects" | "tasks",
  id: string | null | undefined,
  what: string,
): Promise<void> {
  if (!id) return;
  const row = await db.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first();
  if (!row) throw notFound(what);
}

export function taskRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.post("/tasks", async (c) => {
    const input = taskCreateSchema.parse(await c.req.json());
    assertWaitingSummary(input.data ?? {});
    assertHumanAction(input.data);
    const db = c.env.DB;
    assertDirectStatus(input.status, ["open"]);
    await assertRefExists(db, "projects", input.project_id, "project");
    await assertRefExists(db, "tasks", input.parent_id, "parent task");
    const ts = now();
    const id = generateId("task");
    await db
      .prepare(
        "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        id,
        input.project_id ?? null,
        input.parent_id ?? null,
        input.title,
        "open",
        input.notes ?? "",
        stringifyJson(input.data ?? {}),
        ts,
        ts,
      )
      .run();
    if (waitingOnHuman(input.data)) {
      await addEvent(db, { taskId: id }, "task.human_request", {});
      await recomputeTaskState(db, id);
    }
    return c.json(taskOut(await getTask(db, id)), 201);
  });

  // 状態機械を入れたときに一度だけ流す。今の状態を出来事の続きとして残す
  app.post("/tasks/state-seed", async (c) => c.json(await seedTaskStates(c.env.DB)));

  app.get("/tasks", async (c) => {
    const url = new URL(c.req.url);
    const conditions: string[] = [];
    const binds: unknown[] = [];
    const status = url.searchParams.get("status");
    if (status) {
      conditions.push("status = ?");
      binds.push(status);
    }
    const projectId = url.searchParams.get("project_id");
    if (projectId) {
      conditions.push("project_id = ?");
      binds.push(projectId);
    }
    const parentId = url.searchParams.get("parent_id");
    if (parentId) {
      conditions.push("parent_id = ?");
      binds.push(parentId);
    }
    const q = url.searchParams.get("q");
    if (q) {
      conditions.push("title LIKE ?");
      binds.push(`%${q}%`);
    }
    const { limit, offset } = pageParams(url);
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM tasks ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    )
      .bind(...binds, limit, offset)
      .all<TaskRow>();
    return c.json(pageResult(results.map(taskOut), limit, offset));
  });

  // GET はタスクと、その lease・artifact・直近のイベントを返す (6.8)
  app.get("/tasks/:id", async (c) => {
    const db = c.env.DB;
    const task = await getTask(db, c.req.param("id"));
    const leases = await db
      .prepare("SELECT * FROM leases WHERE task_id = ? ORDER BY acquired_at DESC")
      .bind(task.id)
      .all();
    const artifacts = await db
      .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY updated_at DESC")
      .bind(task.id)
      .all();
    const events = await db
      .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT 20")
      .bind(task.id)
      .all();
    return c.json({
      ...taskOut(task),
      leases: leases.results.map((l) => ({
        ...l,
        external_ref: parseJson((l as { external_ref: string }).external_ref, {}),
      })),
      artifacts: artifacts.results.map((a) => ({
        ...a,
        data: parseJson((a as { data: string }).data, {}),
      })),
      recent_events: events.results.map((e) => ({
        ...e,
        payload: parseJson((e as { payload: string }).payload, {}),
      })),
    });
  });

  app.patch("/tasks/:id", async (c) => {
    const db = c.env.DB;
    const task = await getTask(db, c.req.param("id"));
    const input = taskPatchSchema.parse(await c.req.json());
    if (input.status !== task.status) assertDirectStatus(input.status, ["cancelled", "open"]);
    assertHumanAction(input.data);
    // CN-21: 部分更新でも更新後の data で判定する
    assertWaitingSummary(
      input.data !== undefined ? input.data : parseJson<Record<string, unknown>>(task.data, {}),
    );
    await assertRefExists(db, "projects", input.project_id, "project");
    await assertRefExists(db, "tasks", input.parent_id, "parent task");
    await db
      .prepare(
        "UPDATE tasks SET title = ?, status = ?, notes = ?, data = ?, parent_id = ?, project_id = ?, updated_at = ? WHERE id = ?",
      )
      .bind(
        input.title ?? task.title,
        task.status,
        input.notes ?? task.notes,
        input.data !== undefined ? stringifyJson(input.data) : task.data,
        input.parent_id !== undefined ? input.parent_id : task.parent_id,
        input.project_id !== undefined ? input.project_id : task.project_id,
        now(),
        task.id,
      )
      .run();
    // 取り消し・開き直しと、あなたへの頼みの出し入れを出来事にして、状態機械で状態を決め直す
    if (input.status !== undefined && input.status !== task.status) {
      await addEvent(
        db,
        { taskId: task.id },
        input.status === "cancelled" ? "task.cancelled" : "task.reopened",
        {},
      );
    }
    if (input.data !== undefined) {
      const was = waitingOnHuman(parseJson<Record<string, unknown>>(task.data, {}));
      const now_ = waitingOnHuman(input.data);
      if (!was && now_) await addEvent(db, { taskId: task.id }, "task.human_request", {});
      if (was && !now_) await addEvent(db, { taskId: task.id }, "task.human_answered", {});
    }
    await recomputeTaskState(db, task.id);
    return c.json(taskOut(await getTask(db, task.id)));
  });

  return app;
}
