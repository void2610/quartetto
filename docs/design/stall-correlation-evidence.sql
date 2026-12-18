-- Read-only operator check. Bind the exact received event ID (?1) and the intended subscription ID (?2).
-- An accepted delivery is HTTP acceptance, not proof of client-side processing.
SELECT e.id AS event_id,e.lease_id,e.occurred_at,
 CASE WHEN l.id IS NOT NULL AND l.task_id=e.task_id AND l.project_id=e.project_id AND a.kind='muse'
   AND EXISTS(SELECT 1 FROM worker_starts w WHERE w.lease_id=l.id AND w.task_id=l.task_id AND w.host_id IS NOT NULL AND (l.host_id IS NULL OR w.host_id=l.host_id) AND json_extract(w.input,'$.kind')='muse')
 THEN 'matched_muse' ELSE 'unattributed' END AS attribution,
 (SELECT count(*) FROM mcp_task_events x WHERE x.event_name=e.event_name AND x.lease_id=e.lease_id AND x.activity_at=e.activity_at) AS same_progress_events,
 (SELECT count(*) FROM mcp_event_deliveries x JOIN mcp_event_subscriptions s ON s.id=x.subscription_id AND s.event_name=e.event_name AND s.project_id=e.project_id WHERE x.event_id=e.id AND x.subscription_id=?2 AND x.status='accepted' AND x.response_code BETWEEN 200 AND 299) AS accepted,
 (SELECT count(*) FROM mcp_event_deliveries x WHERE x.event_id=e.id AND x.subscription_id=?2 AND x.status='pending') AS pending,
 (SELECT count(*) FROM mcp_event_deliveries x WHERE x.event_id=e.id AND x.subscription_id=?2 AND x.status='failed') AS failed,
 e.stall_first_seen_ms,e.stall_last_seen_ms,
 e.stall_last_seen_ms-e.stall_first_seen_ms AS emitted_observed_ms,
 (SELECT CAST((s.last_seen-s.first_seen)/1000 AS INTEGER) FROM mcp_task_progress_samples s WHERE s.lease_id=e.lease_id AND s.progress_at=e.activity_at) AS surviving_observed_seconds
FROM mcp_task_events e LEFT JOIN leases l ON l.id=e.lease_id LEFT JOIN agents a ON a.id=l.agent_id
WHERE e.event_name='task.stalled' AND e.id=?1
 AND EXISTS(SELECT 1 FROM mcp_event_subscriptions q
    WHERE q.id=?2 AND q.event_name=e.event_name AND q.project_id=e.project_id);
