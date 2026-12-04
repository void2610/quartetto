-- lease ごとの最新の worker.status を1行だけ読む (type の索引を選ぶと worker.status を全件読む)
CREATE INDEX IF NOT EXISTS events_lease_type ON events(lease_id, type, seq);
-- 今回の判断の束 (done の question_to_human を resolved_at で絞る)
CREATE INDEX IF NOT EXISTS agenda_kind_status_resolved ON agenda(kind, status, resolved_at);
-- 起こしの照合は、直近の発言を ref に持つ agenda だけを引く
CREATE INDEX IF NOT EXISTS agenda_ref ON agenda(ref);
CREATE INDEX IF NOT EXISTS utterances_class_created ON utterances(classification, created_at);
-- 新しい順の上から N 件 (GET /v1/tasks・context の直近の成果物) を並べ替えなしで読む
CREATE INDEX IF NOT EXISTS tasks_updated ON tasks(updated_at);
CREATE INDEX IF NOT EXISTS artifacts_updated ON artifacts(updated_at);
CREATE INDEX IF NOT EXISTS leases_executor ON leases(executor_id);
-- 状態ごとのタスク数。GROUP BY は終わったタスクも毎回すべて読み、タスクが増えるほど重くなる
CREATE TABLE IF NOT EXISTS task_status_counts (
  status TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);
INSERT OR REPLACE INTO task_status_counts (status, n) SELECT status, COUNT(*) FROM tasks GROUP BY status;
CREATE TRIGGER IF NOT EXISTS task_status_counts_ai AFTER INSERT ON tasks BEGIN
  INSERT INTO task_status_counts (status, n) VALUES (new.status, 1)
    ON CONFLICT(status) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER IF NOT EXISTS task_status_counts_ad AFTER DELETE ON tasks BEGIN
  UPDATE task_status_counts SET n = n - 1 WHERE status = old.status;
  DELETE FROM task_status_counts WHERE status = old.status AND n <= 0;
END;
CREATE TRIGGER IF NOT EXISTS task_status_counts_au AFTER UPDATE OF status ON tasks WHEN old.status IS NOT new.status BEGIN
  UPDATE task_status_counts SET n = n - 1 WHERE status = old.status;
  DELETE FROM task_status_counts WHERE status = old.status AND n <= 0;
  INSERT INTO task_status_counts (status, n) VALUES (new.status, 1)
    ON CONFLICT(status) DO UPDATE SET n = n + 1;
END;
