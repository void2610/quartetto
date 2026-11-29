-- Console の伝言への画像の添付 (FIX-46, CN-26)。実体は R2 ではなく D1 に置く。追加だけ (DP-01)
CREATE TABLE console_attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_console_attachments_message ON console_attachments (message_id);
