// tasks (6.4, 6.8)。Hub は状態ラベルや中身を検証せず、形式だけを見る (H-09, T-01〜T-03)
import {
  generateId,
  taskAcceptanceSchema,
  taskCreateSchema,
  taskPatchSchema,
  taskSymptomCreateSchema,
  taskSymptomDropSchema,
  validateAfterTask,
  validateHumanAction,
  validateTaskWaitingSummary,
} from "@quartetto/core";
import { Hono } from "hono";
import { addEvent, now, pageParams, pageResult, parseJson, stringifyJson } from "../db/helpers.js";
import type { Env } from "../env.js";
import { ApiError, notFound } from "../errors.js";
import { recomputeTaskState, seedTaskStates, syncHumanWait } from "../task-state.js";
import { writeTask } from "../task-write.js";
import { writeWaiting } from "../waiting-write.js";
import { workerAdmission } from "../worker-admission.js";

/** 状態は出来事から Hub が決める。直接変えられるのは取り消し (cancelled) と開き直し (open) だけ */
const DIRECT_STATUS_ERROR =
  "status: タスクの状態は出来事 (Worker の付け外し・PR・あなたへの頼み) から Hub が決める。直接変えられるのは取り消し (cancelled) と開き直し (open) だけ";

function assertDirectStatus(status: string | undefined, allowed: readonly string[]): void {
  if (status === undefined || allowed.includes(status)) return;
  throw new ApiError("validation_failed", DIRECT_STATUS_ERROR, { issues: [DIRECT_STATUS_ERROR] });
}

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

/** 先のタスクを待つ印 (after_task) が読まれないまま未着手として起こされ続けないよう、条件待ちの外では断る */
function assertAfterTask(data: Record<string, unknown> | undefined): void {
  const errors = validateAfterTask(data);
  if (errors.length > 0) {
    throw new ApiError("validation_failed", errors.join("; "), { issues: errors });
  }
}

/** 人間が止めたタスクの後でやることは止めで取り消されるので、残すと期限切れとして出続ける */
async function dropFollowupsOnHold(db: D1Database, taskId: string): Promise<void> {
  const { results } = await db
    .prepare("SELECT id FROM agenda WHERE ref = ? AND kind = 'followup' AND status = 'open'")
    .bind(taskId)
    .all<{ id: string }>();
  if (results.length === 0) return;
  const at = now();
  // 知らせは呼び出し側 (タスクの更新) の writeTask が最後に1回出すので、ここでは inbox を渡さない
  await writeWaiting({ DB: db }, async (writeRow) => {
    for (const r of results) {
      await writeRow({
        kind: "agenda-update",
        id: r.id,
        status: "dropped",
        resolvedAt: at,
        updatedAt: at,
        onlyIfOpen: true,
      });
    }
    await addEvent(db, { taskId }, "agenda.dropped_by_hold", {
      agenda_ids: results.map((r) => r.id),
    });
  });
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

export interface TaskSymptomRow {
  id: string;
  task_id: string;
  message_id: string | null;
  source: string | null;
  words: string;
  scene: string | null;
  said_at: string;
  created_at: string;
  dropped_at: string | null;
  drop_reason: string | null;
}

/** 取り下げていない症状を、言われた順に返す */
export async function openSymptoms(db: D1Database, taskId: string): Promise<TaskSymptomRow[]> {
  const rows = await db
    .prepare(
      "SELECT * FROM task_symptoms WHERE task_id = ? AND dropped_at IS NULL ORDER BY said_at, created_at",
    )
    .bind(taskId)
    .all<TaskSymptomRow>();
  return rows.results;
}

/** タスクに結ばれた PR のうち、マージも閉じもされていないものの ref */
/** 中断のタスクに待つ条件を書いたら開き直す。interrupted のままでは起こしが止まらず、待つ印が効かない */
export function reopenWhenWaiting<T extends { status?: string; data?: Record<string, unknown> }>(
  current: string,
  input: T,
): T {
  const waiting = input.data?.waiting_on;
  if (current !== "interrupted" || input.status !== undefined) return input;
  return waiting === "condition" || waiting === "hold" ? { ...input, status: "open" } : input;
}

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
    assertWaitingSummary(input.data ?? {});
    assertHumanAction(input.data);
    assertAfterTask(input.data);
    const db = c.env.DB;
    assertDirectStatus(input.status, ["open"]);
    await assertRefExists(db, "projects", input.project_id, "project");
    await assertRefExists(db, "tasks", input.parent_id, "parent task");
    const ts = now();
    const id = generateId("task");
    // 作成と状態の再計算を1つの writeTask に入れ、ConsoleInbox への知らせは最後に1回だけ出す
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
      await syncHumanWait(c.env, id, writeRow);
    });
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
    const symptoms = await openSymptoms(db, task.id);
    const row = taskOut(task);
    return c.json({
      ...row,
      worker_start: await workerAdmission(db, task.project_id, row, symptoms),
      symptoms,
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
    const input = reopenWhenWaiting(task.status, taskPatchSchema.parse(await c.req.json()));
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
    assertHumanAction(input.data);
    const prior = parseJson<Record<string, unknown>>(task.data, {});
    // 古い data を運ぶだけの書き込みは通し、待ちの印を書き換えるときだけ判定する
    if (
      input.data !== undefined &&
      (input.data.after_task !== prior.after_task || input.data.waiting_on !== prior.waiting_on)
    ) {
      assertAfterTask(input.data);
    }
    // CN-21: 部分更新でも更新後の data で判定する
    assertWaitingSummary(
      input.data !== undefined ? input.data : parseJson<Record<string, unknown>>(task.data, {}),
    );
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
      // 取り消し・開き直しと、あなたへの頼みの出し入れを出来事にして、状態機械で状態を決め直す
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
      const before = parseJson<Record<string, unknown>>(task.data, {});
      if (input.data?.waiting_on === "hold" && before.waiting_on !== "hold") {
        await dropFollowupsOnHold(db, task.id);
      }
      await syncHumanWait(c.env, task.id, writeRow);
    });
    return c.json(taskOut(await getTask(db, task.id)));
  });

  // 人間の言った症状を写す。Console の発言は原文を Hub が写し、Conductor の言い換えを入れない
  app.post("/tasks/:id/symptoms", async (c) => {
    const db = c.env.DB;
    const task = await getTask(db, c.req.param("id"));
    const input = taskSymptomCreateSchema.parse(await c.req.json());
    let words = input.words ?? "";
    let saidAt = now();
    if (input.message_id !== undefined) {
      const msg = await db
        .prepare("SELECT text, created_at FROM console_messages WHERE id = ?")
        .bind(input.message_id)
        .first<{ text: string | null; created_at: string }>();
      if (!msg) throw notFound("console message");
      if (!msg.text) {
        throw new ApiError("validation_failed", "message_id: 文の無い発言は症状にできない", {
          issues: ["message_id: 文の無い発言は症状にできない"],
        });
      }
      const dup = await db
        .prepare("SELECT * FROM task_symptoms WHERE task_id = ? AND message_id = ?")
        .bind(task.id, input.message_id)
        .first<TaskSymptomRow>();
      if (dup) return c.json(dup, 200);
      words = msg.text;
      saidAt = msg.created_at;
    }
    const row: TaskSymptomRow = {
      id: generateId("symptom"),
      task_id: task.id,
      message_id: input.message_id ?? null,
      source: input.source ?? null,
      words,
      scene: input.scene ?? null,
      said_at: saidAt,
      created_at: now(),
      dropped_at: null,
      drop_reason: null,
    };
    await db
      .prepare(
        "INSERT INTO task_symptoms (id, task_id, message_id, source, words, scene, said_at, created_at, dropped_at, drop_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        row.id,
        row.task_id,
        row.message_id,
        row.source,
        row.words,
        row.scene,
        row.said_at,
        row.created_at,
        row.dropped_at,
        row.drop_reason,
      )
      .run();
    await addEvent(db, { taskId: task.id }, "task.symptom_added", {
      symptom_id: row.id,
      message_id: row.message_id,
    });
    await recomputeTaskState(c.env, task.id);
    return c.json(row, 201);
  });

  // 人間が取り下げた症状、または写し違いを外す。理由は経過に残す
  app.post("/tasks/:id/symptoms/:sid/drop", async (c) => {
    const db = c.env.DB;
    const task = await getTask(db, c.req.param("id"));
    const input = taskSymptomDropSchema.parse(await c.req.json());
    const row = await db
      .prepare("SELECT * FROM task_symptoms WHERE id = ? AND task_id = ?")
      .bind(c.req.param("sid"), task.id)
      .first<TaskSymptomRow>();
    if (!row) throw notFound("symptom");
    if (row.dropped_at) return c.json(row);
    const at = now();
    await db
      .prepare("UPDATE task_symptoms SET dropped_at = ?, drop_reason = ? WHERE id = ?")
      .bind(at, input.reason, row.id)
      .run();
    await addEvent(db, { taskId: task.id }, "task.symptom_dropped", {
      symptom_id: row.id,
      reason: input.reason,
    });
    await recomputeTaskState(c.env, task.id);
    return c.json({ ...row, dropped_at: at, drop_reason: input.reason });
  });

  // 受け取り。開いた症状のすべてに判定が要る。1 件でも残れば受け取らず、残る症状の原文を返す
  app.post("/tasks/:id/acceptances", async (c) => {
    const db = c.env.DB;
    const task = await getTask(db, c.req.param("id"));
    const input = taskAcceptanceSchema.parse(await c.req.json());
    const open = await openSymptoms(db, task.id);
    const byId = new Map(open.map((s) => [s.id, s]));
    const unknown = input.checks
      .filter((ch) => !byId.has(ch.symptom_id))
      .map((ch) => ch.symptom_id);
    if (unknown.length > 0) {
      const msg = `checks: このタスクの開いた症状ではない: ${unknown.join(", ")}`;
      throw new ApiError("validation_failed", msg, { issues: [msg] });
    }
    const checked = new Set(input.checks.map((ch) => ch.symptom_id));
    const missing = open.filter((s) => !checked.has(s.id));
    if (missing.length > 0) {
      const msg = `見ていない症状があります。それぞれの場面のコマを見てから判定を付けてください: ${missing
        .map((s) => `${s.id}「${s.words}」`)
        .join(" / ")}`;
      throw new ApiError("validation_failed", msg, {
        issues: [msg],
        missing: missing.map((s) => ({ id: s.id, words: s.words, scene: s.scene })),
      });
    }
    const remaining = input.checks
      .filter((ch) => ch.verdict === "remains")
      .map((ch) => {
        const s = byId.get(ch.symptom_id) as TaskSymptomRow;
        return { id: s.id, words: s.words, scene: s.scene };
      });
    const accepted = remaining.length === 0;
    await addEvent(
      db,
      { taskId: task.id, leaseId: input.lease_id ?? null },
      accepted ? "task.accepted" : "task.acceptance_failed",
      { checks: input.checks },
    );
    await recomputeTaskState(c.env, task.id);
    return c.json({ accepted, remaining, task: taskOut(await getTask(db, task.id)) }, 201);
  });

  return app;
}
