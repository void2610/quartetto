ALTER TABLE pools ADD COLUMN usage_failure TEXT;

DROP VIEW pool_state;
CREATE VIEW pool_state AS
 SELECT id, capacity, description, usage, usage_failed_at, usage_failure, created_at, updated_at,
        paused_until AS manual_paused_until, usage_paused_until,
        CASE WHEN paused_until IS NULL OR usage_paused_until > paused_until
             THEN usage_paused_until ELSE paused_until END AS paused_until
 FROM pools;
