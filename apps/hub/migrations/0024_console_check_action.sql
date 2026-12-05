-- Console の「現状確認」(action: check) を入れられるよう、console_messages の action の CHECK に 'check' を足す
-- SQLite は CHECK を ALTER できないので、同じ列・既定値の新しい表に写して入れ替える (この表を参照する外部キーは無い)
CREATE TABLE console_messages_new (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('answer', 'go', 'stop', 'check', 'retry', 'note')),
  ref TEXT,
  text TEXT,
  created_at TEXT NOT NULL,
  picked_at TEXT,
  source TEXT NOT NULL DEFAULT 'console',
  delivered_at TEXT,
  delivery_failed_at TEXT
);
INSERT INTO console_messages_new (id, action, ref, text, created_at, picked_at, source, delivered_at, delivery_failed_at)
  SELECT id, action, ref, text, created_at, picked_at, source, delivered_at, delivery_failed_at FROM console_messages;
DROP TABLE console_messages;
ALTER TABLE console_messages_new RENAME TO console_messages;
CREATE INDEX console_messages_picked ON console_messages(picked_at, created_at);
CREATE INDEX console_messages_created ON console_messages(created_at);
