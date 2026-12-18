-- Keep the observation window that produced a stall after the live sample is cleared.
-- Old events and non-stall events have no observation window.
ALTER TABLE mcp_task_events ADD COLUMN stall_first_seen_ms INTEGER;
ALTER TABLE mcp_task_events ADD COLUMN stall_last_seen_ms INTEGER CHECK (
  (stall_first_seen_ms IS NULL AND stall_last_seen_ms IS NULL) OR
  (event_name='task.stalled' AND stall_first_seen_ms IS NOT NULL
    AND stall_last_seen_ms IS NOT NULL AND stall_last_seen_ms>=stall_first_seen_ms)
);
