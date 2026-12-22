// tasks (6.4, 6.8)。Hub は状態ラベルや中身を検証せず、形式だけを見る (H-09, T-01〜T-03)
import { generateId, taskCreateSchema, taskPatchSchema } from "@quartetto/core";
import { Hono } from "hono";
import { addEvent, now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { recomputeTaskState } from "../task-state.js";
import { writeTask } from "../task-write.js";

/** 状態は出来事から Hub が決める。直接変えられるのは取り消し (cancelled) と開き直し (open) だけ */
const DIRECT_STATUS_ERROR =
  "status: タスクの状態は出来事 (Worker の付け外し・PR) から Hub が決める。直接変えられるのは取り消し (cancelled) と開き直し (open) だけ";

function assertDirectStatus(status: string | undefined, allowed: readonly string[]): void {
  if (status === undefined || allowed.includes(status)) return;
  throw new ApiError("validation_failed", DIRECT_STATUS_ERROR, { issues: [DIRECT_STATUS_ERROR] });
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
  data: parseJson<Record<string, unknown>>(r.data, {}),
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

/** タスクに結ばれた PR のうち、マージも閉じもされていないものの ref */
async function openPrRefs(db: D1Database, taskId: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      "SELECT ref FROM artifacts WHERE task_id = ? AND kind = 'pr' AND (state IS NULL OR state NOT IN ('merged', 'closed'))",
    )
    .bind(taskId)
    .all<{ ref: string }>();
  return results.map((r) => r.ref);
}

export function taskRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.post("/tasks", async (c) => {
    const input = taskCreateSchema.parse(await c.req.json());
    const db = c.env.DB;
    assertDirectStatus(input.status, ["open"]);
    await assertRefExists(db, "projects", input.project_id, "project");
    await assertRefExists(db, "tasks", input.parent_id, "parent task");
    const ts = now();
    const id = generateId("task");
    await writeTask(c.env, async (writeRow) => {
      await writeRow({
        kind: "insert",
        id,
        projectId: input.project_id ?? null,
        parentId: input.parent_id ?? null,
        title: input.title,
        status: "open",
        notes: input.notes ?? "",
        data: stringifyJson(input.data ?? {}),
        createdAt: ts,
        updatedAt: ts,
      });
    });
    return c.json(taskOut(await getTask(db, id)), 201);
  });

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
    const row = taskOut(task);
    return c.json({
      ...row,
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
    const openPrs =
      input.status === "cancelled" && task.status !== "cancelled"
        ? await openPrRefs(db, task.id)
        : [];
    if (openPrs.length > 0 && !input.pr_action) {
      throw new ApiError(
        "validation_failed",
        `pr_action: 開いた PR (${openPrs.join("、")}) があります。閉じるか残すかを pr_action ({"action": "close" | "keep", "reason": "..."}) で決めてから取り消してください。close なら PR も閉じます`,
        { issues: ["pr_action: 開いた PR のあるタスクの取り消しに要る"], open_prs: openPrs },
      );
    }
    await assertRefExists(db, "projects", input.project_id, "project");
    await assertRefExists(db, "tasks", input.parent_id, "parent task");
    // 更新と状態の再計算を1つの writeTask に入れ、ConsoleInbox への知らせは最後に1回だけ出す
    await writeTask(c.env, async (writeRow) => {
      await writeRow({
        kind: "update",
        id: task.id,
        title: input.title ?? task.title,
        status: task.status,
        notes: input.notes ?? task.notes,
        data: input.data !== undefined ? stringifyJson(input.data) : task.data,
        parentId: input.parent_id !== undefined ? input.parent_id : task.parent_id,
        projectId: input.project_id !== undefined ? input.project_id : task.project_id,
        updatedAt: now(),
      });
      // 取り消し・開き直しを出来事にして、状態機械で状態を決め直す
      if (input.status !== undefined && input.status !== task.status) {
        await addEvent(
          db,
          { taskId: task.id },
          input.status === "cancelled" ? "task.cancelled" : "task.reopened",
          openPrs.length > 0 && input.pr_action
            ? { open_prs: openPrs, pr_action: input.pr_action }
            : {},
        );
      }
      await recomputeTaskState(c.env, task.id, writeRow);
    });
    return c.json(taskOut(await getTask(db, task.id)));
  });

  return app;
}
