-- Read-only. Bind ?1 to the subscription ID, ?2 to an ISO UTC lower bound.
-- The final numbers describe creation lag; HTTP receipt remains a separate measurement.
WITH timing AS (
  SELECT (CAST(round(unixepoch(e.activity_at, 'subsec') * 1000) AS INTEGER) % 60000) AS due_second_ms,
         round((unixepoch(e.occurred_at, 'subsec') - unixepoch(e.activity_at, 'subsec')) * 1000)
           AS creation_lag_ms,
         d.status, d.attempts, d.response_code
  FROM mcp_event_deliveries d
  JOIN mcp_task_events e ON e.id = d.event_id
  WHERE d.subscription_id = ?1 AND e.event_name = 'loop.tick'
    AND unixepoch(e.occurred_at, 'subsec') >= unixepoch(?2, 'subsec')
)
SELECT COUNT(*) AS emitted,
       COUNT(CASE WHEN status = 'accepted' AND response_code BETWEEN 200 AND 299
                       AND attempts = 1 THEN 1 END) AS accepted_first_try,
       MIN(due_second_ms) AS min_due_second_ms, MAX(due_second_ms) AS max_due_second_ms,
       MIN(creation_lag_ms) AS min_creation_lag_ms, MAX(creation_lag_ms) AS max_creation_lag_ms
FROM timing;
