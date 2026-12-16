-- Relay の端末鍵だけではタスクを実行できない。管理者が承認した鍵だけを connection_keys に登録する。
CREATE TABLE runner_nodes (
  host_id TEXT PRIMARY KEY NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL UNIQUE,
  pending_hash TEXT UNIQUE,
  relay_key_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  checked_at TEXT,
  health TEXT,
  CHECK (pending_hash IS NULL OR enabled = 0)
);

CREATE TABLE runner_invitations (
  host_id TEXT PRIMARY KEY NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL
);
