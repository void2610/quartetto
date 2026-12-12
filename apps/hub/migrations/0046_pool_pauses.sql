ALTER TABLE pools ADD COLUMN usage_paused_until TEXT;
ALTER TABLE pools ADD COLUMN usage_failed_at TEXT;

-- 自動停止の印があっても、リセット時刻と異なる期限は人が上書きした可能性がある。
UPDATE pools SET usage_paused_until = paused_until, paused_until = NULL
 WHERE paused_until IS NOT NULL AND json_valid(usage)
 AND json_extract(usage, '$.paused_by_usage') = 1
 AND EXISTS (SELECT 1 FROM json_each(usage, '$.windows') w WHERE json_extract(w.value, '$.resets_at') = pools.paused_until);

CREATE VIEW pool_state AS
 SELECT id, capacity, description, usage, usage_failed_at, created_at, updated_at,
        paused_until AS manual_paused_until, usage_paused_until,
        CASE WHEN paused_until IS NULL OR usage_paused_until > paused_until
             THEN usage_paused_until ELSE paused_until END AS paused_until
 FROM pools;
