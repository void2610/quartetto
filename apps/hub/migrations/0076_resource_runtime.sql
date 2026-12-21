-- Only the quota sampler needs a renewable lock. A release from an expired owner
-- must not be able to remove a new owner's lock.
CREATE TABLE usage_monitor (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Keep historical task and lease IDs, including the original resource identity.
-- Remove the old slot from scheduling even when an upgrade interrupted its lease.
DROP VIEW dispatch_agents;
CREATE TABLE retired_lease_agents (
  lease_id TEXT PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL
);
INSERT INTO retired_lease_agents (lease_id, agent_id, name)
SELECT l.id, a.id, a.name FROM leases l JOIN agents a ON l.agent_id = a.id
WHERE a.kind = 'conductor';

-- Keep the event fold consistent on the next refresh. Finish the retired
-- assignments before reopening work whose last active worker disappeared.
INSERT INTO events(task_id,lease_id,type,payload,created_at)
SELECT task_id,id,'lease.released','{"reason":"resource_retired"}',strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM leases WHERE status='active' AND id IN (SELECT lease_id FROM retired_lease_agents);
INSERT INTO events(task_id,type,payload,created_at)
SELECT id,'task.reopened','{"reason":"resource_retired"}',strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM tasks
WHERE status='in_progress'
  AND id IN (SELECT task_id FROM leases WHERE status='active' AND id IN (SELECT lease_id FROM retired_lease_agents))
  AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task_id=tasks.id AND l.status='active'
                  AND l.id NOT IN (SELECT lease_id FROM retired_lease_agents));
UPDATE tasks SET status='open', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE status='in_progress'
  AND id IN (SELECT task_id FROM leases WHERE status='active' AND id IN (SELECT lease_id FROM retired_lease_agents))
  AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.task_id=tasks.id AND l.status='active'
                  AND l.id NOT IN (SELECT lease_id FROM retired_lease_agents));
UPDATE leases
SET status='released', released_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    release_reason='resource_retired', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE status='active' AND id IN (SELECT lease_id FROM retired_lease_agents);
UPDATE leases SET agent_id=NULL WHERE id IN (SELECT lease_id FROM retired_lease_agents);
DELETE FROM primary_agent WHERE agent_id IN (SELECT id FROM agents WHERE kind='conductor');
DELETE FROM organizer_settings WHERE agent_id IN (SELECT id FROM agents WHERE kind='conductor');
DELETE FROM agents WHERE kind='conductor';
CREATE VIEW dispatch_agents AS
SELECT a.*, EXISTS(SELECT 1 FROM primary_agent p WHERE p.agent_id=a.id) AS is_primary FROM agents a;

-- Historical user messages, attachments, events, and artifacts are retained.
-- This queue, delivery checkpoints and process state have no remaining readers.
DROP TABLE conductor_inbox;
DROP TABLE conductor_primary_waits;
DROP TABLE conductor_monitor;
DROP TABLE conductor_owners;
DROP TABLE conductor_state;

-- Starts are authorized by MCP grants. Leave revoked credentials in the audit trail.
UPDATE connection_keys SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE role='request' AND revoked_at IS NULL;

-- Keep historical receipts. Only MCP-owned requests may still enter the queue.
UPDATE external_start_inbox SET status='refused',reason='MCP 認証が必要です',
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE mcp_owner IS NULL AND status='pending';

-- Revise the stock rule installed by 0051, without editing custom instructions.
UPDATE projects SET config=json_set(config, '$.brief_rules', json((
 SELECT json_group_array(
   CASE WHEN value='pnpm verify は流さない（報告のコミットの CI は Conductor の側で流す）。代わりに、報告と push の前に pnpm test:verify（mods を含む全 workspace）を流す' THEN '報告と push の前に pnpm test:verify で全 workspace をテストする。コミットの CI は GitHub Actions で確認する。' ELSE value END
 ) FROM json_each(projects.config,'$.brief_rules')
))) WHERE id='quartetto' AND json_type(config,'$.brief_rules')='array'
 AND EXISTS(SELECT 1 FROM json_each(projects.config,'$.brief_rules') WHERE value='pnpm verify は流さない（報告のコミットの CI は Conductor の側で流す）。代わりに、報告と push の前に pnpm test:verify（mods を含む全 workspace）を流す');

-- Recent choices in the operator console, including the last answered question.
CREATE INDEX agenda_recent_answers ON agenda(resolved_at DESC, id DESC)
WHERE kind='question_to_human' AND status='done' AND resolved_at IS NOT NULL AND resolution IS NOT NULL;

-- Do not ask twice for a memory review the operator already handled.
CREATE INDEX memory_reviews_target ON memory_reviews(kind, memory_ids);
