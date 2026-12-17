ALTER TABLE mcp_existing_task_starts ADD COLUMN source_request_id TEXT;
ALTER TABLE mcp_existing_task_starts ADD COLUMN source_lease_id TEXT;
ALTER TABLE mcp_existing_task_starts ADD COLUMN source_version INTEGER;
