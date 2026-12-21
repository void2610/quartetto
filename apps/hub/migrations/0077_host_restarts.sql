-- MCP から頼まれた端末の Runner・Muse の再起動。Runner が poll で受け取り、結果を書き戻す
CREATE TABLE host_restarts (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  mcp_owner TEXT NOT NULL,
  request_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  target TEXT NOT NULL CHECK (target IN ('runner', 'muse')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
  reason TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (client_id, mcp_owner, request_id)
);
CREATE INDEX host_restarts_open ON host_restarts (host_id, status, created_at)
  WHERE status IN ('pending', 'running');
