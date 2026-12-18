-- Read-only. Bind ?1 to one subscription ID, ?2 to the first known scheduled
-- slot (Unix ms), and ?3 to the observation time (Unix ms). Only use a window
-- known to be continuously subscribed at this phase. Three minutes of grace.
WITH RECURSIVE limits AS (
  SELECT id, loop_interval_ms AS interval_ms, ?2 AS first_at,
         min(?3 - 180000, expires_at - 1) AS last_at
  FROM mcp_event_subscriptions
  WHERE id = ?1 AND event_name = 'loop.tick' AND loop_interval_ms > 0
    AND typeof(?2) = 'integer' AND typeof(?3) = 'integer'
    AND loop_next_at IS NOT NULL AND (loop_next_at - ?2) % loop_interval_ms = 0
),
slots(id, scheduled_at, interval_ms, last_at) AS (
  SELECT id, first_at, interval_ms, last_at FROM limits
  WHERE first_at <= last_at AND (last_at - first_at) / interval_ms < 120
  UNION ALL
  SELECT id, scheduled_at + interval_ms, interval_ms, last_at FROM slots
  WHERE scheduled_at + interval_ms <= last_at
)
SELECT COUNT(*) AS expected,
       COUNT(CASE WHEN e.id IS NULL THEN 1 END) AS not_emitted,
       COUNT(CASE WHEN e.id IS NOT NULL AND d.event_id IS NULL THEN 1 END) AS no_delivery_row,
       COUNT(CASE WHEN d.status = 'accepted' AND d.response_code BETWEEN 200 AND 299 THEN 1 END) AS accepted,
       COUNT(CASE WHEN d.status = 'accepted' AND d.response_code BETWEEN 200 AND 299
                       AND d.attempts > 1 THEN 1 END) AS accepted_after_retry,
       COUNT(CASE WHEN d.event_id IS NOT NULL
                       AND NOT (d.status = 'accepted' AND COALESCE(d.response_code BETWEEN 200 AND 299, 0))
                  THEN 1 END) AS not_accepted
FROM slots s
LEFT JOIN mcp_task_events e ON e.id = 'loop_' || s.id || '_' || s.scheduled_at AND e.event_name = 'loop.tick'
LEFT JOIN mcp_event_deliveries d ON d.event_id = e.id AND d.subscription_id = s.id;
