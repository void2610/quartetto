-- Console だけで Conductor とやり取りできるようにする (FIX-39, CN-18)。追加だけ (DP-01)
ALTER TABLE console_messages ADD COLUMN source TEXT NOT NULL DEFAULT 'console';
CREATE TABLE console_replies (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  in_reply_to TEXT,
  turn_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE conductor_state (
  id TEXT PRIMARY KEY CHECK (id = 'conductor'),
  state TEXT NOT NULL CHECK (state IN ('working', 'idle')),
  session_id TEXT,
  turn_started_at TEXT,
  turn_completed_at TEXT,
  heartbeat_at TEXT,
  updated_at TEXT NOT NULL
);
