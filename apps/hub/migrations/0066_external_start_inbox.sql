-- 旧受付の保留分は、外部クライアントへの所有権を推測せずに終了する。
UPDATE duet_start_inbox
SET status='refused', reason='旧受付は終了しました。外部クライアントの受付から再登録してください',
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE status='pending';

CREATE TABLE external_start_inbox (
  client_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  input TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','refused')),
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (client_id, request_id)
);
CREATE INDEX external_start_inbox_pending ON external_start_inbox(status, created_at, client_id, request_id);
