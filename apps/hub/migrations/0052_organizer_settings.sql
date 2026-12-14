-- 整理役をどの Worker で回すかを1行で持ち、3つとも null なら既定のクラウドのセッションにする。
CREATE TABLE organizer_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  agent_id TEXT,
  provider_id TEXT,
  host_id TEXT,
  updated_at TEXT NOT NULL
);
