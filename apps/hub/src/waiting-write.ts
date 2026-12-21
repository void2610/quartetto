// 「あなた待ち」に出る行を書く道はここ1つに寄せる。判断のカードなどの agenda の行と、
// 人の手の作業の済み (human_done) の成果物の行は、種類を問わずすべて writeWaiting を通り、
// 行が変わったら ConsoleInbox へ1回だけ知らせる。タスクの行そのものは task-write.ts が持つ。
// 種類ごとに道を分けると、タスクの状態が変わらない変更 (すでに待ちのタスクへカードを足す等) で
// 知らせが漏れて、開いたままの Console に新しい「あなた待ち」が出てこない。
import { HUMAN_DONE_KIND } from "@quartetto/core";
import { consoleInboxClient } from "./console-inbox.js";
import type { Env } from "./env.js";

/** あなた待ちの行を書くのに要る環境。ConsoleInbox が無い環境では知らせない
 * (Console の内側では、各操作の最後の notifyInbox が1回知らせる) */
export type WaitingWriteEnv = Pick<Env, "DB" | "CONSOLE_INBOX">;

export const AGENDA_LIST_KINDS_SQL = "('followup', 'rule_candidate', 'waiting_on')";

/** 要対応と確認事項への書き込み。SQL は writeWaiting の中だけが持つ */
export type WaitingRowWrite =
  | {
      kind: "answer-question";
      id: string;
      version: string;
      updatedAt: string;
      answer: string | null;
    }
  | {
      kind: "agenda-manage";
      id: string;
      version: string;
      updatedAt: string;
      expected: "open" | "done";
      change: { action: "delete" } | { action: "remind"; dueAt: string | null };
    }
  | {
      kind: "agenda-insert";
      id: string;
      agendaKind: string;
      content: string;
      ref: string | null;
      dueAt: string | null;
      options: string;
      createdAt: string;
      updatedAt: string;
    }
  | {
      kind: "agenda-update";
      id: string;
      status: string;
      resolvedAt: string | null;
      /** 省くと今の resolution を残す。渡すとその値 (null 含む) で上書きする */
      resolution?: string | null;
      updatedAt: string;
      /** true なら open の行だけを変える */
      onlyIfOpen?: boolean;
    }
  | {
      kind: "human-done-insert";
      id: string;
      taskId: string;
      leaseId: string | null;
      ref: string;
      state: string | null;
      data: string;
      createdAt: string;
      updatedAt: string;
    }
  | {
      kind: "human-done-update";
      id: string;
      state: string | null;
      data: string;
      taskId: string;
      leaseId: string | null;
      updatedAt: string;
    };

/** writeWaiting の中で行を書く口。1回の writeWaiting の中では何回書いても知らせは最後に1回 */
export type WaitingRowWriter = (write: WaitingRowWrite) => Promise<void>;

/**
 * あなた待ちに出る行を書く唯一の関数。apply の中で writeRow を呼んで行を書き、
 * 添付やタスクの状態の再計算まで済ませてから、行が変わっていれば
 * ConsoleInbox へ1回だけ知らせる。apply が失敗しても、すでに変わった行は知らせる。
 * 知らせ自体の失敗で書き込みを失敗にはしない (タスクの書き込みと同じ扱い)。
 */
export async function writeWaiting<T>(
  env: WaitingWriteEnv,
  apply: (writeRow: WaitingRowWriter) => Promise<T>,
): Promise<T> {
  let changed = false;
  const writeRow: WaitingRowWriter = async (write) => {
    switch (write.kind) {
      case "agenda-insert":
        await env.DB.prepare(
          "INSERT INTO agenda (id, kind, content, ref, due_at, status, options, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)",
        )
          .bind(
            write.id,
            write.agendaKind,
            write.content,
            write.ref,
            write.dueAt,
            write.options,
            write.createdAt,
            write.updatedAt,
          )
          .run();
        break;
      case "answer-question": {
        const { id, version, updatedAt, answer } = write;
        const reopen = answer === null;
        const result = await env.DB.prepare(
          `UPDATE agenda SET updated_at = ?, status = ?, resolved_at = ?, resolution = ?
           WHERE id = ? AND kind = 'question_to_human' AND status = ? AND updated_at = ?
             AND (status = 'open' OR json_type(resolution,'$.answer') = 'text')
             AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(agenda.options) WHERE value = ?))`,
        )
          .bind(
            updatedAt,
            reopen ? "open" : "done",
            reopen ? null : updatedAt,
            reopen ? null : JSON.stringify({ answer }),
            id,
            reopen ? "done" : "open",
            version,
            answer,
            answer,
          )
          .run();
        if (result.meta.changes !== 1)
          throw new Error("質問または選択肢が変わりました。再読み込みしてください。");
        break;
      }
      case "agenda-manage": {
        const drop = write.change.action === "delete";
        // 一覧を開いてから解決・再設定された項目や判断カードは変更しない
        const result = await env.DB.prepare(
          `UPDATE agenda SET updated_at = ?, status = ?, resolved_at = ?,
           due_at = CASE WHEN ? THEN due_at ELSE ? END
           WHERE id = ? AND kind IN ${AGENDA_LIST_KINDS_SQL} AND status = ? AND updated_at = ?`,
        )
          .bind(
            write.updatedAt,
            drop ? "dropped" : "open",
            drop ? write.updatedAt : null,
            drop ? 1 : 0,
            write.change.action === "remind" ? write.change.dueAt : null,
            write.id,
            write.expected,
            write.version,
          )
          .run();
        if (result.meta.changes !== 1)
          throw new Error("確認事項が更新または削除されています。一覧を再読み込みしてください。");
        break;
      }
      case "agenda-update":
        await env.DB.prepare(
          `UPDATE agenda SET status = ?, resolved_at = ?,
             resolution = CASE WHEN ? THEN ? ELSE resolution END, updated_at = ?
           WHERE id = ? AND (? = 0 OR status = 'open')`,
        )
          .bind(
            write.status,
            write.resolvedAt,
            write.resolution !== undefined ? 1 : 0,
            write.resolution ?? null,
            write.updatedAt,
            write.id,
            write.onlyIfOpen ? 1 : 0,
          )
          .run();
        break;
      case "human-done-insert":
        await env.DB.prepare(
          "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
          .bind(
            write.id,
            write.taskId,
            write.leaseId,
            HUMAN_DONE_KIND,
            write.ref,
            write.state,
            write.data,
            write.createdAt,
            write.updatedAt,
          )
          .run();
        break;
      case "human-done-update":
        await env.DB.prepare(
          "UPDATE artifacts SET state = ?, data = ?, task_id = ?, lease_id = ?, updated_at = ? WHERE id = ?",
        )
          .bind(write.state, write.data, write.taskId, write.leaseId, write.updatedAt, write.id)
          .run();
        break;
    }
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
