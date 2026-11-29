-- Console (15節, CN-07)。追加だけ (DP-01)
ALTER TABLE agenda ADD COLUMN options TEXT NOT NULL DEFAULT '[]';
CREATE TABLE console_messages (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('answer', 'go', 'stop', 'retry', 'note')),
  ref TEXT,
  text TEXT,
  created_at TEXT NOT NULL,
  picked_at TEXT
);
CREATE INDEX console_messages_picked ON console_messages(picked_at, created_at);
