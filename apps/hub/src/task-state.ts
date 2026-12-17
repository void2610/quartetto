// タスクの状態を、そのタスクの出来事から core の状態機械で決め直して書く (docs/design/task-state.md)
import {
  HUMAN_DONE_KIND,
  TASK_STATE_EVENT_TYPES,
  foldTaskStateDetail,
  generateId,
  humanDoneEventSeq,
  isHumanActionTask,
  isHumanDoneArtifact,
  isHumanDoneRef,
} from "@quartetto/core";
import { addEvent, now, parseJson, stringifyJson } from "./db/helpers.js";
import { ApiError } from "./errors.js";
import { type TaskRowWriter, type TaskWriteEnv, writeTask } from "./task-write.js";
import { type WaitingRowWriter, writeWaiting } from "./waiting-write.js";

/** タスクの data と、人間待ちだったことがあるか (task.human_request の出来事) */
async function taskDataAndHumanHistory(
  db: D1Database,
  taskId: string,
): Promise<{ data: Record<string, unknown>; wasWaitingOnHuman: boolean } | null> {
  const task = await db
    .prepare("SELECT data FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ data: string }>();
  if (!task) return null;
  const request = await db
    .prepare("SELECT 1 AS x FROM events WHERE task_id = ? AND type = 'task.human_request' LIMIT 1")
    .bind(taskId)
    .first();
  return {
    data: parseJson<Record<string, unknown>>(task.data, {}),
    wasWaitingOnHuman: request !== null,
  };
}

/**
 * 人の手の作業のタスクならその data を、違えば null を返す。
 * 見分けは core の isHumanActionTask の1か所で決める
 */
export async function humanActionTaskData(
  db: D1Database,
  taskId: string | null | undefined,
): Promise<Record<string, unknown> | null> {
  if (!taskId?.startsWith("tsk_")) return null;
  const found = await taskDataAndHumanHistory(db, taskId);
  if (!found) return null;
  return isHumanActionTask(found.data, found.wasWaitingOnHuman) ? found.data : null;
}

function humanDoneError(message: string): ApiError {
  return new ApiError("validation_failed", message, { issues: [message] });
}

/**
 * human_done の登録を認めてよいか確かめる。人の手の作業のタスクに限り、
 * ref の記録が実在し、con_… なら人間の発言、evt_… ならそのタスクの出来事であること。
 * 満たさなければ ApiError で断る
 */
export async function assertHumanDoneRef(
  db: D1Database,
  taskId: string | null | undefined,
  ref: string,
): Promise<string> {
  if (!taskId) {
    throw humanDoneError(
      "human_done: 人の手の作業のタスクの task_id が要ります。ref は人間の発言 (con_…) か、そのタスクの出来事 (evt_<seq>) です",
    );
  }
  if (!isHumanDoneRef(ref)) {
    throw humanDoneError(
      `human_done: ref ${ref} は人間の発言 (con_…) でも、そのタスクの出来事 (evt_<seq>) でもありません`,
    );
  }
  const found = await taskDataAndHumanHistory(db, taskId);
  if (!found) throw humanDoneError(`human_done: タスク ${taskId} がありません`);
  if (!isHumanActionTask(found.data, found.wasWaitingOnHuman)) {
    throw humanDoneError(
      "human_done: 人の手の作業のタスク (waiting_on が human だったことがあり、human_action か why_human を持つもの) にだけ登録できます。ほかのタスクは成果物の URL で完了にしてください",
    );
  }
  const seq = humanDoneEventSeq(ref);
  if (seq !== null) {
    const event = await db
      .prepare("SELECT task_id FROM events WHERE seq = ?")
      .bind(seq)
      .first<{ task_id: string | null }>();
    if (!event) throw humanDoneError(`human_done: 出来事 ${ref} がありません`);
    if (event.task_id !== taskId) {
      throw humanDoneError(`human_done: 出来事 ${ref} はこのタスクの出来事ではありません`);
    }
    return taskId;
  }
  const message = await db
    .prepare("SELECT source FROM console_messages WHERE id = ?")
    .bind(ref)
    .first<{ source: string }>();
  if (!message) {
    const reply = await db
      .prepare("SELECT 1 AS x FROM console_replies WHERE id = ? LIMIT 1")
      .bind(ref)
      .first()
      .catch(() => null);
    throw humanDoneError(
      reply
        ? `human_done: ${ref} は人間の発言ではありません (Conductor の返事です)`
        : `human_done: 人間の発言 ${ref} がありません`,
    );
  }
  if (message.source !== "console" && message.source !== "chat") {
    throw humanDoneError(`human_done: ${ref} は人間の発言ではありません`);
  }
  return taskId;
}

export interface HumanDoneArtifactRow {
  id: string;
  task_id: string | null;
  lease_id: string | null;
  kind: string;
  ref: string;
  state: string | null;
  data: string;
  created_at: string;
  updated_at: string;
}

/**
 * human_done をタスクの成果物として登録し、状態を決め直す。
 * 同じ (kind, ref) があればその行を上書きし、出来事を足して完了へ移す
 * (開き直したタスクを同じ記録で閉じ直せるようにするため)
 */
export async function registerHumanDoneArtifact(
  env: TaskWriteEnv,
  input: {
    taskId?: string | null;
    ref: string;
    leaseId?: string | null;
    state?: string | null;
    data?: Record<string, unknown>;
  },
  writeRow?: TaskRowWriter,
): Promise<HumanDoneArtifactRow> {
  // human_done の行を書いたら writeWaiting が ConsoleInbox へ1回知らせる
  // (タスクの状態が変わらなくても、済みの記録が増えたことを知らせる)。
  // 呼び出し側の writeTask の中なら、知らせはそちらの最後の1回に任せる
  if (writeRow) {
    return writeWaiting({ DB: env.DB }, (w) =>
      registerHumanDoneArtifactWith(env, input, w, writeRow),
    );
  }
  return writeWaiting(env, (w) => registerHumanDoneArtifactWith(env, input, w));
}

async function registerHumanDoneArtifactWith(
  env: TaskWriteEnv,
  input: {
    taskId?: string | null;
    ref: string;
    leaseId?: string | null;
    state?: string | null;
    data?: Record<string, unknown>;
  },
  writeWaitingRow: WaitingRowWriter,
  writeRow?: TaskRowWriter,
): Promise<HumanDoneArtifactRow> {
  const db = env.DB;
  const existing = await db
    .prepare("SELECT * FROM artifacts WHERE kind = ? AND ref = ?")
    .bind(HUMAN_DONE_KIND, input.ref)
    .first<HumanDoneArtifactRow>();
  const taskId = await assertHumanDoneRef(db, input.taskId ?? existing?.task_id, input.ref);
  const ts = now();
  let id: string;
  if (existing) {
    id = existing.id;
    await writeWaitingRow({
      kind: "human-done-update",
      id: existing.id,
      state: input.state !== undefined ? input.state : existing.state,
      data:
        input.data !== undefined
          ? stringifyJson({
              ...parseJson<Record<string, unknown>>(existing.data, {}),
              ...input.data,
            })
          : existing.data,
      taskId,
      leaseId: input.leaseId !== undefined ? input.leaseId : existing.lease_id,
      updatedAt: ts,
    });
  } else {
    id = generateId("artifact");
    await writeWaitingRow({
      kind: "human-done-insert",
      id,
      taskId,
      leaseId: input.leaseId ?? null,
      ref: input.ref,
      state: input.state ?? null,
      data: stringifyJson(input.data ?? {}),
      createdAt: ts,
      updatedAt: ts,
    });
  }
  await addEvent(db, { taskId, leaseId: input.leaseId ?? existing?.lease_id ?? null }, "artifact", {
    kind: HUMAN_DONE_KIND,
    ref: input.ref,
    from: existing?.state ?? null,
    to: input.state ?? existing?.state ?? null,
  });
  // 状態の再計算の知らせは writeWaiting の最後の1回に寄せる (inbox を渡さない)
  if (writeRow) await recomputeTaskStateWith(db, taskId, writeRow);
  else await recomputeTaskState({ DB: db, scheduleTaskEvent: env.scheduleTaskEvent }, taskId);
  const row = await db
    .prepare("SELECT * FROM artifacts WHERE id = ?")
    .bind(id)
    .first<HumanDoneArtifactRow>();
  return row as HumanDoneArtifactRow;
}

async function foldFor(db: D1Database, taskId: string) {
  const types = TASK_STATE_EVENT_TYPES;
  const rows = await db
    .prepare(
      `SELECT type, lease_id, payload FROM events WHERE task_id = ? AND type IN (${types.map(() => "?").join(", ")}) ORDER BY seq`,
    )
    .bind(taskId, ...types)
    .all<{ type: string; lease_id: string | null; payload: string }>();
  const events = rows.results.map((r) => ({
    type: r.type,
    lease_id: r.lease_id,
    payload: parseJson<Record<string, unknown>>(r.payload, {}),
  }));
  // 成果物は state の無い登録では出来事にならないので、タスクに付いた http(s) の成果物を先頭の出来事として足して関門に数える。
  // human_done も同じく数えるが、人の手の作業のタスクに付いたものだけにする
  const artifacts = await db
    .prepare(
      "SELECT kind, ref, lease_id, state, data FROM artifacts WHERE task_id = ? AND kind != 'pr' AND (ref LIKE 'http://%' OR ref LIKE 'https://%' OR kind = 'human_done')",
    )
    .bind(taskId)
    .all<{
      kind: string;
      ref: string;
      lease_id: string | null;
      state: string | null;
      data: string;
    }>()
    .catch(() => ({
      results: [] as {
        kind: string;
        ref: string;
        lease_id: string | null;
        state: string | null;
        data: string;
      }[],
    }));
  const humanData = artifacts.results.some((a) => isHumanDoneArtifact(a))
    ? await humanActionTaskData(db, taskId)
    : null;
  const deliverables = artifacts.results
    .filter((a) => !isHumanDoneArtifact(a) || humanData !== null)
    .map((a) => ({
      type: "artifact",
      lease_id: a.lease_id,
      payload: {
        kind: a.kind,
        ref: a.ref,
        state: a.state,
        // デプロイの面の判定は登録した側が data.deploy に書く。fold の関門にそのまま渡す
        deploy: parseJson<Record<string, unknown>>(a.data, {}).deploy,
      },
    }));
  // 本番のデプロイの記録は面ごとに1行 (kind: deployment)。出来事の順によらず関門に効くので最後に足す
  const deployments = await db
    .prepare("SELECT ref, data FROM artifacts WHERE kind = 'deployment'")
    .all<{ ref: string; data: string }>()
    .catch(() => ({ results: [] as { ref: string; data: string }[] }));
  const deployEvents = deployments.results.map((d) => {
    const data = parseJson<Record<string, unknown>>(d.data, {});
    return {
      type: "deploy.recorded",
      lease_id: null,
      payload: {
        surface: d.ref.replace(/^deployment:/, ""),
        sha: data.sha,
        includes: data.includes,
      },
    };
  });
  return foldTaskStateDetail([...deliverables, ...events, ...deployEvents]);
}

/** 状態機械を入れる前のタスクは出来事から今の状態にならないので、今の状態を task.state_seed で引き継ぐ (一度だけ流す) */
export async function seedTaskStates(db: D1Database): Promise<{ seeded: number; total: number }> {
  const tasks = await db
    .prepare("SELECT id, status FROM tasks")
    .all<{ id: string; status: string }>();
  let seeded = 0;
  for (const t of tasks.results) {
    if ((await foldFor(db, t.id)).state === t.status) continue;
    await addEvent(db, { taskId: t.id }, "task.state_seed", { to: t.status });
    seeded += 1;
  }
  return { seeded, total: tasks.results.length };
}

/** 出来事を足した後に呼ぶ。状態が変わったときだけ書き、経過に task.status を残す */
export async function recomputeTaskState(
  env: TaskWriteEnv,
  taskId: string | null | undefined,
  writeRow?: TaskRowWriter,
): Promise<void> {
  if (!taskId) return;
  // 状態が変われば writeTask が ConsoleInbox へ知らせる。呼び出し側の writeTask の中ならそちらに任せる
  if (writeRow) return recomputeTaskStateWith(env.DB, taskId, writeRow);
  return writeTask(env, (w) => recomputeTaskStateWith(env.DB, taskId, w));
}

async function recomputeTaskStateWith(
  db: D1Database,
  taskId: string,
  writeRow: TaskRowWriter,
): Promise<void> {
  const folded = await foldFor(db, taskId);
  const next = folded.state;
  const current = await db
    .prepare("SELECT status FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ status: string }>();
  if (!current) return;
  // デプロイに含まれたことが分かった分は、状態が変わらなくても出来事に残す。
  // 後の記録が含む一覧から外れても待ちに戻さないため (片面だけ出たときも含む)
  for (const s of folded.deploy_newly_satisfied) {
    await addEvent(db, { taskId }, "deploy.satisfied", { sha: s.sha, surfaces: s.surfaces });
  }
  if (current.status === next) return;
  await writeRow({ kind: "status", id: taskId, status: next, updatedAt: now() });
  await addEvent(db, { taskId }, "task.status", {
    from: current.status,
    to: next,
    ...(folded.reason ? { reason: folded.reason } : {}),
    ...(folded.deploy_surfaces.length > 0 ? { surfaces: folded.deploy_surfaces } : {}),
  });
}

/**
 * 人間の返事を待っているかを出来事に写す。待ちは2つの出どころがある:
 * タスクの data.waiting_on が human（人の手の作業）と、ref がそのタスクの開いた question_to_human（判断のカード）。
 * どちらかが残っている間は待ち、すべて無くなったら答えとする。出来事の最後が今の待ちと食い違うときだけ足す
 */
export async function syncHumanWait(
  env: TaskWriteEnv,
  taskId: string | null | undefined,
  writeRow?: TaskRowWriter,
): Promise<void> {
  if (!taskId?.startsWith("tsk_")) return;
  // 状態が変われば writeTask が ConsoleInbox へ知らせる。呼び出し側の writeTask の中ならそちらに任せる
  if (writeRow) return syncHumanWaitWith(env.DB, taskId, writeRow);
  return writeTask(env, (w) => syncHumanWaitWith(env.DB, taskId, w));
}

async function syncHumanWaitWith(
  db: D1Database,
  taskId: string,
  writeRow: TaskRowWriter,
): Promise<void> {
  const task = await db
    .prepare("SELECT data FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ data: string }>();
  if (!task) return;
  const card = await db
    .prepare(
      "SELECT 1 AS x FROM agenda WHERE ref = ? AND kind = 'question_to_human' AND status = 'open' LIMIT 1",
    )
    .bind(taskId)
    .first();
  const waiting =
    parseJson<Record<string, unknown>>(task.data, {}).waiting_on === "human" || card !== null;
  const last = await db
    .prepare(
      "SELECT type FROM events WHERE task_id = ? AND type IN ('task.human_request', 'task.human_answered') ORDER BY seq DESC LIMIT 1",
    )
    .bind(taskId)
    .first<{ type: string }>();
  const recorded = last?.type === "task.human_request";
  if (waiting !== recorded) {
    await addEvent(db, { taskId }, waiting ? "task.human_request" : "task.human_answered", {});
  }
  await recomputeTaskStateWith(db, taskId, writeRow);
}
