-- Only a newly authorized MCP submission can attach a start to an existing task.
CREATE TABLE mcp_existing_task_starts (
  run_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  expected_updated_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE(client_id,request_id),
  FOREIGN KEY(client_id,request_id) REFERENCES external_start_inbox(client_id,request_id) ON DELETE CASCADE
);
