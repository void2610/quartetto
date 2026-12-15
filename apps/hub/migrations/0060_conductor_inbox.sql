-- 初回だけ既存の履歴を飛ばし、監視プロセスの停止中もカーソルを維持する。
CREATE TABLE conductor_monitor (
  id INTEGER PRIMARY KEY CHECK(id=1),
  cursor INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  snapshot TEXT NOT NULL DEFAULT '{}'
);
INSERT INTO conductor_monitor(id,cursor) SELECT 1,COALESCE(MAX(seq),0) FROM events;
CREATE TABLE conductor_owners (
  role TEXT PRIMARY KEY CHECK(role IN ('monitor','reader')),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
-- 状態を差し替えるたびに別の連番を払い出し、古い受領確認で次の通知が消えないようにする。
CREATE TABLE conductor_inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  slot TEXT NOT NULL UNIQUE,
  message_id TEXT UNIQUE REFERENCES console_messages(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE conductor_primary_waits (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  requirements TEXT,
  since INTEGER NOT NULL
);
