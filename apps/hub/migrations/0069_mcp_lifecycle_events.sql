-- Extend the existing durable outbox without resetting subscription signing keys, expiry,
-- retries, attempt leases or delivered IDs. Drop children before the renamed parents:
-- D1 keeps foreign keys enabled throughout migrations.
DROP TRIGGER mcp_task_event_fanout;
DROP TRIGGER mcp_task_completed;
ALTER TABLE mcp_event_deliveries RENAME TO mcp_event_deliveries_0067;
ALTER TABLE mcp_task_events RENAME TO mcp_task_events_0067;
ALTER TABLE mcp_event_subscriptions RENAME TO mcp_event_subscriptions_0067;

CREATE TABLE mcp_event_subscriptions (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL CHECK (event_name IN ('task.stalled','task.completed','worker.status','worker.needs_input','instruction.status')),
  target TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  secret_digest TEXT NOT NULL,
  previous_secret_ciphertext TEXT,
  previous_secret_until INTEGER,
  verified_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE mcp_task_events (
  id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL CHECK (event_name IN ('task.stalled','task.completed','worker.status','worker.needs_input','instruction.status')),
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  lease_id TEXT,
  activity_at TEXT,
  occurred_at TEXT NOT NULL,
  lifecycle_status TEXT,
  instruction_seq INTEGER,
  UNIQUE(event_name,lease_id,activity_at),
  CHECK (
    (event_name='worker.status' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status IN ('starting','running','held','needs_input','usage_limited','finished','failed') AND instruction_seq IS NULL)
    OR (event_name='worker.needs_input' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status='needs_input' AND instruction_seq IS NULL)
    OR (event_name='instruction.status' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status IN ('delivered','failed','unknown') AND instruction_seq IS NOT NULL)
    OR (event_name IN ('task.stalled','task.completed') AND lifecycle_status IS NULL AND instruction_seq IS NULL)
  )
);
CREATE TABLE mcp_event_deliveries (
  event_id TEXT NOT NULL REFERENCES mcp_task_events(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES mcp_event_subscriptions(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','failed')),
  response_code INTEGER,
  PRIMARY KEY(event_id,subscription_id)
);
INSERT INTO mcp_event_subscriptions SELECT * FROM mcp_event_subscriptions_0067;
INSERT INTO mcp_task_events(id,event_name,project_id,task_id,lease_id,activity_at,occurred_at)
  SELECT id,event_name,project_id,task_id,lease_id,activity_at,occurred_at FROM mcp_task_events_0067;
INSERT INTO mcp_event_deliveries SELECT * FROM mcp_event_deliveries_0067;
DROP TABLE mcp_event_deliveries_0067;
DROP TABLE mcp_task_events_0067;
DROP TABLE mcp_event_subscriptions_0067;
CREATE INDEX mcp_event_subscriptions_filter ON mcp_event_subscriptions(project_id,event_name,expires_at);
CREATE INDEX mcp_event_subscriptions_expiry ON mcp_event_subscriptions(expires_at);
CREATE INDEX mcp_task_events_task_occurrence ON mcp_task_events(task_id,occurred_at);
CREATE INDEX mcp_task_events_retention ON mcp_task_events(occurred_at);
CREATE INDEX mcp_event_deliveries_due ON mcp_event_deliveries(status,due_at);
CREATE INDEX mcp_event_deliveries_subscription ON mcp_event_deliveries(subscription_id);
CREATE INDEX mcp_event_deliveries_claim ON mcp_event_deliveries(claim_id) WHERE claim_id IS NOT NULL;
CREATE TRIGGER mcp_task_event_fanout AFTER INSERT ON mcp_task_events BEGIN
  INSERT INTO mcp_event_deliveries(event_id,subscription_id,due_at)
    SELECT NEW.id,id,unixepoch()*1000 FROM mcp_event_subscriptions
    WHERE project_id=NEW.project_id AND event_name=NEW.event_name AND expires_at>unixepoch()*1000;
END;
CREATE TRIGGER mcp_task_completed AFTER UPDATE OF status ON tasks
WHEN OLD.status<>'done' AND NEW.status='done' AND NEW.project_id IS NOT NULL BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,occurred_at)
    SELECT 'evt_'||lower(hex(randomblob(16))),'task.completed',NEW.project_id,NEW.id,NEW.updated_at
    WHERE EXISTS (SELECT 1 FROM mcp_event_subscriptions WHERE project_id=NEW.project_id
      AND event_name='task.completed' AND expires_at>unixepoch()*1000);
END;

-- Do not emit for heartbeats, held result research or receipt retries.
CREATE TRIGGER mcp_worker_status AFTER UPDATE OF status,result,lease_id ON worker_starts
WHEN NEW.lease_id IS NOT NULL AND NEW.status<>'queued'
AND (OLD.status <> NEW.status OR OLD.lease_id IS NOT NEW.lease_id
  OR (NEW.status='held' AND
    (CASE WHEN json_extract(OLD.result,'$.state') IN ('needs_input','usage_limited')
      THEN json_extract(OLD.result,'$.state') ELSE 'held' END)
    <>
    (CASE WHEN json_extract(NEW.result,'$.state') IN ('needs_input','usage_limited')
      THEN json_extract(NEW.result,'$.state') ELSE 'held' END))) BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,lease_id,occurred_at,lifecycle_status)
    SELECT 'evt_'||lower(hex(randomblob(16))),'worker.status',t.project_id,NEW.task_id,NEW.lease_id,NEW.updated_at,
      CASE WHEN NEW.status='held' AND json_extract(NEW.result,'$.state') IN ('needs_input','usage_limited')
        THEN json_extract(NEW.result,'$.state') ELSE NEW.status END
    FROM tasks t WHERE t.id=NEW.task_id AND EXISTS (
      SELECT 1 FROM mcp_event_subscriptions s WHERE s.project_id=t.project_id
        AND s.event_name='worker.status' AND s.expires_at>unixepoch()*1000);
END;
CREATE TRIGGER mcp_worker_needs_input AFTER UPDATE OF status,result,lease_id ON worker_starts
WHEN NEW.lease_id IS NOT NULL AND (
  (NEW.status='held' AND json_extract(NEW.result,'$.state')='needs_input'
    AND (OLD.status<>'held' OR json_extract(OLD.result,'$.state') IS NOT 'needs_input' OR OLD.lease_id IS NOT NEW.lease_id))
  OR (NEW.status='finished' AND json_extract(NEW.result,'$.status')='needs_input' AND OLD.status<>'finished')
) BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,lease_id,occurred_at,lifecycle_status)
    SELECT 'evt_'||lower(hex(randomblob(16))),'worker.needs_input',t.project_id,NEW.task_id,NEW.lease_id,NEW.updated_at,'needs_input'
    FROM tasks t WHERE t.id=NEW.task_id AND EXISTS (
      SELECT 1 FROM mcp_event_subscriptions s WHERE s.project_id=t.project_id
        AND s.event_name='worker.needs_input' AND s.expires_at>unixepoch()*1000);
END;
CREATE TRIGGER mcp_instruction_status AFTER UPDATE OF state ON worker_instructions
WHEN OLD.state<>NEW.state AND NEW.state IN ('delivered','failed','unknown') BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,lease_id,occurred_at,lifecycle_status,instruction_seq)
    SELECT 'evt_'||lower(hex(randomblob(16))),'instruction.status',l.project_id,NEW.task_id,NEW.lease_id,NEW.updated_at,NEW.state,NEW.seq
    FROM leases l JOIN tasks t ON t.id=NEW.task_id AND t.project_id=l.project_id
    WHERE l.id=NEW.lease_id AND EXISTS (
      SELECT 1 FROM mcp_event_subscriptions s WHERE s.project_id=t.project_id
        AND s.event_name='instruction.status' AND s.expires_at>unixepoch()*1000);
END;
