-- Claim tokens are scoped by authenticated principal and project. The task ID is
-- deliberately not a foreign key: deleting a task must not allow a replay to recreate it.
CREATE TABLE mcp_task_write_requests (
  principal_digest TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  task_id TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (principal_digest, project_id, request_id)
);
