-- Read-only. ?1 is an array of known {"project_id": "...", "id": "..."} subscription mappings.
-- ?2 is the inclusive UTC start of a period when those subscriptions were active.
-- Do not use this aggregate to assert a client received an event, or to close an issue.
WITH intended AS (
  SELECT DISTINCT json_extract(value, '$.project_id') AS project_id,
                  json_extract(value, '$.id') AS subscription_id
  FROM json_each(?1)
  WHERE json_type(value, '$.project_id') = 'text' AND json_type(value, '$.id') = 'text'
), candidates AS (
  SELECT e.id, n.subscription_id,
         EXISTS (SELECT 1 FROM leases l JOIN agents a ON a.id = l.agent_id
           WHERE l.id = e.lease_id AND l.task_id = e.task_id AND l.project_id = e.project_id
           AND a.kind = 'muse' AND EXISTS (
             SELECT 1 FROM worker_starts w
             WHERE w.lease_id = l.id AND w.task_id = l.task_id AND w.host_id IS NOT NULL
               AND (l.host_id IS NULL OR w.host_id = l.host_id)
               AND json_extract(w.input, '$.kind') = 'muse'
           )) AS matched_muse
  FROM mcp_task_events e JOIN intended n ON n.project_id = e.project_id
  WHERE e.event_name = 'task.stalled' AND unixepoch(e.occurred_at, 'subsec') >= unixepoch(?2, 'subsec')
)
SELECT (SELECT COUNT(*) FROM intended) AS monitored,
       COUNT(*) AS candidates,
       COUNT(CASE WHEN c.matched_muse = 0 THEN 1 END) AS unverified_owner,
       COUNT(CASE WHEN d.event_id IS NULL THEN 1 END) AS no_intended_delivery,
       COUNT(CASE WHEN d.status = 'pending' THEN 1 END) AS pending,
       COUNT(CASE WHEN d.event_id IS NOT NULL AND d.status <> 'pending'
                  AND NOT (d.status = 'accepted' AND COALESCE(d.response_code BETWEEN 200 AND 299, 0))
                  THEN 1 END) AS not_accepted,
       COUNT(CASE WHEN d.status = 'accepted' AND d.response_code BETWEEN 200 AND 299 THEN 1 END)
         AS http_accepted
FROM candidates c LEFT JOIN mcp_event_deliveries d
  ON d.event_id = c.id AND d.subscription_id = c.subscription_id;
