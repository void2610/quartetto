// タスクの行を書く道はここ1つに寄せる。作成・更新・状態の再計算・data の書き換えは
// すべて writeTask を通り、行が変わったら ConsoleInbox へ1回だけ知らせる。
// 開いたままの Console はこの知らせで読み直すので、知らせが無いと新しい「あなた待ち」が
// 返事や様子の更新まで出てこない。知らせの中身の形は今までどおり (notify だけ)。
import { consoleInboxClient } from "./console-inbox.js";
import type { Env } from "./env.js";
import { ApiError } from "./errors.js";

/** タスクを書くのに要る環境。ConsoleInbox が無い環境 (テスト・Console の内側) では知らせない */
export type TaskWriteEnv = Pick<Env, "DB" | "CONSOLE_INBOX" | "scheduleTaskEvent">;

/** タスクの行への書き込み。SQL は writeTask の中だけが持つ */
export type TaskRowWrite =
  | {
      kind: "insert";
      together?: D1PreparedStatement;
      id: string;
      projectId: string | null;
      parentId: string | null;
      title: string;
      status: string;
      notes: string;
      data: string;
      createdAt: string;
      updatedAt: string;
    }
  | {
      kind: "update";
      id: string;
      title: string;
      status: string;
      notes: string;
      data: string;
      parentId: string | null;
      projectId: string | null;
      updatedAt: string;
    }
  | {
      kind: "rename-open";
      id: string;
      projectId: string;
      title: string;
      expectedUpdatedAt: string;
      updatedAt: string;
      together: D1PreparedStatement;
    }
  | {
      kind: "complete-human";
      id: string;
      expectedUpdatedAt: string;
      updatedAt: string;
      artifactId: string;
    }
  | { kind: "reopen-interrupted"; id: string; expectedUpdatedAt: string; updatedAt: string }
  | { kind: "status"; id: string; status: string; updatedAt: string }
  | { kind: "data"; id: string; data: string; updatedAt: string };

/** writeTask の中で行を書く口。1回の writeTask の中では何回書いても知らせは最後に1回 */
export type TaskRowWriter = (write: TaskRowWrite) => Promise<void>;

/**
 * タスクの行を書く唯一の関数。apply の中で writeRow を呼んで行を書き、
 * 出来事の追加や状態の再計算まで済ませてから、行が変わっていれば
 * ConsoleInbox へ1回だけ知らせる。途中の行 (作成直後の open など) で
 * 知らせると、Console が再計算前の状態を読んでしまうため、知らせは最後に置く。
 * apply が失敗しても、すでに変わった行は知らせる (Console の表示を古いままにしない)。
 * 知らせ自体の失敗で書き込みを失敗にはしない (返事や様子の更新と同じ扱い)。
 */
export async function writeTask<T>(
  env: TaskWriteEnv,
  apply: (writeRow: TaskRowWriter) => Promise<T>,
): Promise<T> {
  let changed = false;
  const writeRow: TaskRowWriter = async (write) => {
    switch (write.kind) {
      case "insert": {
        const statement = env.DB.prepare(
          "INSERT INTO tasks (id, project_id, parent_id, title, status, notes, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(
          write.id,
          write.projectId,
          write.parentId,
          write.title,
          write.status,
          write.notes,
          write.data,
          write.createdAt,
          write.updatedAt,
        );
        if (write.together) await env.DB.batch([statement, write.together]);
        else await statement.run();
        break;
      }
      case "update":
        await env.DB.prepare(
          "UPDATE tasks SET title = ?, status = ?, notes = ?, data = ?, parent_id = ?, project_id = ?, updated_at = ? WHERE id = ?",
        )
          .bind(
            write.title,
            write.status,
            write.notes,
            write.data,
            write.parentId,
            write.projectId,
            write.updatedAt,
            write.id,
          )
          .run();
        break;
      case "rename-open": {
        // A scoped metadata edit is not a task state transition and must not race a claim.
        const update = env.DB.prepare(
          `UPDATE tasks SET title=?, updated_at=?
            WHERE id=? AND project_id=? AND status='open' AND updated_at=?
            AND EXISTS (SELECT 1 FROM projects WHERE id=tasks.project_id AND status='active')
            AND NOT EXISTS (SELECT 1 FROM leases WHERE task_id=tasks.id AND released_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM worker_starts WHERE task_id=tasks.id
              AND status IN ('queued','starting','running','held'))`,
        ).bind(write.title, write.updatedAt, write.id, write.projectId, write.expectedUpdatedAt);
        const [result] = await env.DB.batch([update, write.together]);
        if (result?.meta.changes !== 1) return;
        break;
      }
      case "reopen-interrupted": {
        const { id, expectedUpdatedAt, updatedAt } = write;
        // Reopening only returns a stopped task to the queue of available work.
        // A new lease requires a separate authenticated MCP start.
        const marker = crypto.randomUUID();
        const [record] = await env.DB.batch([
          env.DB.prepare(`INSERT INTO events(task_id,type,payload,created_at)
            SELECT id,'task.reopened',json_object('operation',?),? FROM tasks
            WHERE id=? AND status='interrupted' AND updated_at=?
              AND EXISTS(SELECT 1 FROM projects p WHERE p.id=tasks.project_id AND p.status='active')
              AND NOT EXISTS(SELECT 1 FROM leases l WHERE l.task_id=tasks.id AND l.status='active')
              AND NOT EXISTS(SELECT 1 FROM worker_starts s WHERE s.task_id=tasks.id AND s.status IN ('queued','starting','running','held'))
              AND NOT EXISTS(SELECT 1 FROM agenda WHERE ref=tasks.id AND kind='question_to_human' AND status='open')`).bind(
            marker,
            updatedAt,
            id,
            expectedUpdatedAt,
          ),
          env.DB.prepare(`UPDATE tasks SET status='open',updated_at=? WHERE id=?
            AND EXISTS(SELECT 1 FROM events WHERE task_id=? AND type='task.reopened' AND json_extract(payload,'$.operation')=?)`).bind(
            updatedAt,
            id,
            id,
            marker,
          ),
          env.DB.prepare(`INSERT INTO events(task_id,type,payload,created_at)
            SELECT task_id,'task.status','{"from":"interrupted","to":"open"}',? FROM events
            WHERE task_id=? AND type='task.reopened' AND json_extract(payload,'$.operation')=?`).bind(
            updatedAt,
            id,
            marker,
          ),
        ]);
        if (record?.meta.changes !== 1)
          throw new ApiError(
            "stale_base",
            "中断中のタスクを再開できませんでした。最新の状態をご確認ください。",
          );
        break;
      }
      case "complete-human": {
        // Capture exactly one human confirmation. The artifact points at the
        // task's own event. A stale view cannot write any part of this batch.
        const { id, artifactId, expectedUpdatedAt, updatedAt } = write;
        const [record] = await env.DB.batch([
          env.DB.prepare(`INSERT INTO events(task_id,type,payload,created_at)
            SELECT id,'task.human_answered',json_object('confirmation',?),? FROM tasks
            WHERE id=? AND status='waiting' AND updated_at=?
              AND json_extract(data,'$.waiting_on')='human'
              AND (length(trim(json_extract(data,'$.human_action')))>0 OR length(trim(json_extract(data,'$.why_human')))>0)
              AND NOT EXISTS(SELECT 1 FROM leases WHERE task_id=tasks.id AND status='active')
              AND NOT EXISTS(SELECT 1 FROM worker_starts WHERE task_id=tasks.id AND status IN ('queued','starting','running','held'))
              AND NOT EXISTS(SELECT 1 FROM agenda WHERE ref=tasks.id AND kind='question_to_human' AND status='open')`).bind(
            artifactId,
            updatedAt,
            id,
            expectedUpdatedAt,
          ),
          env.DB.prepare(`INSERT INTO artifacts(id,task_id,kind,ref,data,created_at,updated_at)
            SELECT ?,task_id,'human_done','evt_'||seq,'{}',?,? FROM events
            WHERE task_id=? AND type='task.human_answered' AND json_extract(payload,'$.confirmation')=?`).bind(
            artifactId,
            updatedAt,
            updatedAt,
            id,
            artifactId,
          ),
          env.DB.prepare(`INSERT INTO events(task_id,type,payload,created_at)
            SELECT task_id,'artifact',json_object('kind',kind,'ref',ref),? FROM artifacts WHERE id=?`).bind(
            updatedAt,
            artifactId,
          ),
          env.DB.prepare(`UPDATE tasks SET data=json_remove(data,'$.waiting_on'),updated_at=?
            WHERE id=? AND EXISTS(SELECT 1 FROM artifacts WHERE id=? AND task_id=tasks.id)`).bind(
            updatedAt,
            id,
            artifactId,
          ),
        ]);
        if (record?.meta.changes !== 1)
          throw new ApiError(
            "stale_base",
            "作業内容が更新されたか、人の確認だけで完了できないタスクです。一覧を更新してください。",
          );
        break;
      }
      case "status":
        await env.DB.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?")
          .bind(write.status, write.updatedAt, write.id)
          .run();
        break;
      case "data":
        await env.DB.prepare("UPDATE tasks SET data = ?, updated_at = ? WHERE id = ?")
          .bind(write.data, write.updatedAt, write.id)
          .run();
        break;
    }
    if ((write.kind === "status" || write.kind === "update") && write.status === "done")
      env.scheduleTaskEvent?.(write.id, write.updatedAt);
    changed = true;
  };
  try {
    return await apply(writeRow);
  } finally {
    if (changed && env.CONSOLE_INBOX) {
      await consoleInboxClient(env)
        .notify()
        .catch(() => undefined);
    }
  }
}
