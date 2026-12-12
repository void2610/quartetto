// 本番に近い件数の種データ。D1 の読み取り行数 (rows_read) を手元で測るのに使う
export const SEED_NOW = "2026-12-04T03:00:00.000Z";

const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const at = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString();

const UNFINISHED = ["open", "in_progress", "waiting", "review", "interrupted"];

export async function seedRealistic(db: D1Database): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  const add = (sql: string, ...binds: unknown[]) => stmts.push(db.prepare(sql).bind(...binds));

  for (let i = 0; i < 10; i++) {
    add(
      "INSERT INTO projects (id, name, created_at, updated_at, status, sort_order) VALUES (?, ?, ?, ?, ?, ?)",
      `p${i}`,
      `project ${i}`,
      at(i),
      at(i),
      i < 8 ? "active" : "archived",
      i < 5 ? i * 10 : null,
    );
  }
  add(
    "INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('claude', 2, ?, ?)",
    at(0),
    at(0),
  );
  add(
    "INSERT INTO pools (id, capacity, created_at, updated_at) VALUES ('muse', 4, ?, ?)",
    at(0),
    at(0),
  );
  for (let i = 0; i < 6; i++) {
    add(
      "INSERT INTO agents (id, kind, name, pool_id, needs, abilities, config, enabled, sort_order, created_at, updated_at) VALUES (?, 'claude', ?, ?, '[]', '[]', '{}', 1, 10, ?, ?)",
      `e${i}`,
      `exec ${i}`,
      i < 3 ? "claude" : i < 5 ? "muse" : null,
      at(i),
      at(i),
    );
  }
  // tasks 150: 終わっていないもの 20、残りは done / cancelled
  for (let i = 0; i < 150; i++) {
    const status = i < 20 ? UNFINISHED[i % UNFINISHED.length] : i % 7 === 0 ? "cancelled" : "done";
    add(
      "INSERT INTO tasks (id, project_id, title, status, notes, data, created_at, updated_at) VALUES (?, ?, ?, ?, '', '{}', ?, ?)",
      `t${String(i).padStart(3, "0")}`,
      `p${i % 8}`,
      `タスク ${i}`,
      status,
      at(i * 200),
      at(i * 200 + (i % 13) * 7),
    );
  }
  // leases 200: active 4 (うち1つは done のタスクに付いたまま)、残りは released
  for (let i = 0; i < 200; i++) {
    const active = i >= 196;
    const taskIdx = active ? (i === 199 ? 40 : i - 196) : i % 150;
    add(
      "INSERT INTO leases (id, agent_id, project_id, task_id, status, acquired_at, updated_at, released_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      `l${String(i).padStart(3, "0")}`,
      `e${i % 6}`,
      `p${taskIdx % 8}`,
      `t${String(taskIdx).padStart(3, "0")}`,
      active ? "active" : "released",
      at(i * 150),
      at(i * 150 + 30),
      active ? null : at(i * 150 + 30),
    );
  }
  // events 5000。行ごとの INSERT では投入が遅いので、再帰 CTE の1文で作る
  add(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4999),
       k AS (SELECT i, CASE i % 8 WHEN 0 THEN 'worker.status' WHEN 1 THEN 'worker.status'
         WHEN 2 THEN 'lease.acquired' WHEN 3 THEN 'lease.released' WHEN 4 THEN 'conductor.wake'
         WHEN 5 THEN 'conductor.wake' WHEN 6 THEN 'task.status' ELSE 'artifact.updated' END AS type FROM n)
     INSERT INTO events (task_id, lease_id, type, payload, created_at)
     SELECT CASE WHEN type = 'conductor.wake' THEN NULL ELSE printf('t%03d', (i % 200) % 150) END,
            CASE WHEN type = 'conductor.wake' THEN NULL ELSE printf('l%03d', i % 200) END,
            type,
            CASE WHEN type = 'conductor.wake'
              THEN json_object('route', CASE WHEN i % 3 = 0 THEN 'submit' ELSE 'inbox' END)
              ELSE json_object('n', i, 'state', 'working') END,
            strftime('%Y-%m-%dT%H:%M:%fZ', ?, printf('+%d minutes', i * 9))
     FROM k`,
    "2026-11-01T00:00:00.000Z",
  );
  // agenda 300: open 15 (判断のカード・期限付き・followup を混ぜる)、残りは done / dropped
  const kinds = ["question_to_human", "waiting_on", "followup", "rule_candidate"];
  for (let i = 0; i < 300; i++) {
    const open = i >= 285;
    add(
      "INSERT INTO agenda (id, kind, content, due_at, status, created_at, updated_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      `a${String(i).padStart(3, "0")}`,
      kinds[i % 4],
      `議題 ${i}`,
      i % 5 === 0 ? at(i * 140 + 60) : null,
      open ? "open" : i % 9 === 0 ? "dropped" : "done",
      at(i * 140),
      at(i * 140 + 10),
      open ? null : at(i * 140 + 10),
    );
  }
  // memories 60
  for (let i = 0; i < 60; i++) {
    add(
      "INSERT INTO memories (id, scope, kind, content, source, source_kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'user', 'human', ?, ?, ?)",
      `m${String(i).padStart(2, "0")}`,
      i % 2 ? "global" : `project:p${i % 4}`,
      ["decision", "preference", "fact", "lesson"][i % 4],
      `記憶 ${i}`,
      i < 45 ? "active" : i < 55 ? "superseded" : "deleted",
      at(i * 500),
      at(i * 500),
    );
  }
  // console_messages / replies 400 ずつ
  for (let i = 0; i < 400; i++) {
    add(
      "INSERT INTO console_messages (id, action, ref, text, created_at, picked_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      `cm${String(i).padStart(3, "0")}`,
      i % 10 === 0 ? "answer" : "note",
      i % 10 === 0 ? `a${String(i % 300).padStart(3, "0")}` : null,
      `発言 ${i}`,
      at(i * 100),
      i >= 398 ? null : at(i * 100 + 1),
      i >= 398 ? null : at(i * 100 + 1),
    );
    add(
      "INSERT INTO console_replies (id, turn_id, text, created_at, finalized_at) VALUES (?, ?, ?, ?, ?)",
      `cr${String(i).padStart(3, "0")}`,
      `turn${i}`,
      `返事 ${i}`,
      at(i * 100 + 2),
      at(i * 100 + 3),
    );
  }
  // console_attachments 100: 伝言・返事・判断のカードに付く
  for (let i = 0; i < 100; i++) {
    const kind = ["message", "reply", "agenda"][i % 3];
    const owner =
      kind === "message"
        ? `cm${String(i * 4).padStart(3, "0")}`
        : kind === "reply"
          ? `cr${String(i * 4).padStart(3, "0")}`
          : `a${String(200 + i).padStart(3, "0")}`;
    add(
      "INSERT INTO console_attachments (id, message_id, mime, size, data, created_at, owner_kind, owner_id) VALUES (?, ?, 'image/png', 4, ?, ?, ?, ?)",
      `att${String(i).padStart(3, "0")}`,
      owner,
      new Uint8Array([1, 2, 3, 4]),
      at(i * 400),
      kind,
      owner,
    );
  }
  // artifacts 150: pr 100 (開いているのは 8)、残りはほかの種類
  for (let i = 0; i < 150; i++) {
    const pr = i < 100;
    add(
      "INSERT INTO artifacts (id, task_id, lease_id, kind, ref, state, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?)",
      `ar${String(i).padStart(3, "0")}`,
      `t${String(i).padStart(3, "0")}`,
      `l${String(i).padStart(3, "0")}`,
      pr ? "pr" : "doc",
      pr ? `sample-team/quartetto#${i}` : `doc-${i}`,
      pr
        ? i >= 92
          ? ["open", "changes_requested", "ci_failed", "approved"][i % 4]
          : "merged"
        : null,
      at(i * 200),
      at(i * 200 + 5),
    );
  }
  for (let i = 0; i < 30; i++) {
    add(
      "INSERT INTO memory_reviews (id, kind, scope, title, why, memory_ids, status, created_at, answered_at) VALUES (?, ?, 'global', ?, '', '[]', ?, ?, ?)",
      `mr${i}`,
      ["conflict", "overlap", "empty", "instruction"][i % 4],
      `見直し ${i}`,
      i < 5 ? "open" : i < 10 ? "answered" : "applied",
      at(i * 900),
      i < 5 ? null : at(i * 900 + 10),
    );
  }
  // utterances 2000: 4件に1件が instruction。直近の instruction の一部は agenda の ref に入る
  add(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1999)
     INSERT INTO utterances (id, session_id, text, classification, created_at)
     SELECT printf('u%04d', i), 's', '発言 ' || i,
            CASE i % 4 WHEN 0 THEN 'instruction' WHEN 1 THEN 'other' ELSE NULL END,
            strftime('%Y-%m-%dT%H:%M:%fZ', ?, printf('+%d seconds', i * 1410))
     FROM n`,
    "2026-11-01T00:00:00.000Z",
  );
  for (let i = 0; i < 10; i++) {
    add(
      "UPDATE agenda SET ref = ? WHERE id = ?",
      `u${String(1960 + i * 4).padStart(4, "0")}`,
      `a${String(280 + i).padStart(3, "0")}`,
    );
  }
  add("INSERT INTO conductor_state (id, state, updated_at) VALUES ('conductor', 'idle', ?)", at(0));
  for (let i = 0; i < stmts.length; i += 500) await db.batch(stmts.slice(i, i + 500));
}
