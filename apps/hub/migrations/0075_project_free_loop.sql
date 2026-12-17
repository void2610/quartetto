-- A loop belongs to its authenticated subscriber, not to a project. Preserve delivery IDs.
DROP TRIGGER mcp_task_event_fanout;
DROP TRIGGER mcp_task_completed;
DROP TRIGGER mcp_worker_status;
DROP TRIGGER mcp_worker_needs_input;
DROP TRIGGER mcp_instruction_status;
ALTER TABLE mcp_event_deliveries RENAME TO mcp_event_deliveries_0074;
ALTER TABLE mcp_task_events RENAME TO mcp_task_events_0074;
ALTER TABLE mcp_event_subscriptions RENAME TO mcp_event_subscriptions_0074;

CREATE TABLE mcp_event_subscriptions (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL CHECK (event_name IN ('task.stalled','task.completed','worker.status','worker.needs_input','instruction.status','loop.tick')),
  target TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  secret_digest TEXT NOT NULL,
  previous_secret_ciphertext TEXT,
  previous_secret_until INTEGER,
  verified_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  loop_interval_ms INTEGER,
  loop_next_at INTEGER,
  CHECK ((event_name='loop.tick' AND project_id IS NULL AND loop_interval_ms BETWEEN 60000 AND 86400000
    AND loop_interval_ms IS NOT NULL AND loop_next_at IS NOT NULL)
    OR (event_name<>'loop.tick' AND project_id IS NOT NULL AND loop_interval_ms IS NULL AND loop_next_at IS NULL))
);
CREATE TABLE mcp_task_events (
  id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL CHECK (event_name IN ('task.stalled','task.completed','worker.status','worker.needs_input','instruction.status','loop.tick')),
  project_id TEXT,
  task_id TEXT,
  lease_id TEXT,
  activity_at TEXT,
  occurred_at TEXT NOT NULL,
  lifecycle_status TEXT,
  instruction_seq INTEGER,
  UNIQUE(event_name,lease_id,activity_at),
  CHECK ((event_name='loop.tick' AND project_id IS NULL AND task_id IS NULL AND activity_at IS NOT NULL)
    OR (event_name<>'loop.tick' AND project_id IS NOT NULL AND task_id IS NOT NULL)),
  CHECK (
    (event_name='worker.status' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status IN ('starting','running','held','needs_input','usage_limited','finished','failed') AND instruction_seq IS NULL)
    OR (event_name='worker.needs_input' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status='needs_input' AND instruction_seq IS NULL)
    OR (event_name='instruction.status' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status IN ('delivered','failed','unknown') AND instruction_seq IS NOT NULL)
    OR (event_name IN ('task.stalled','task.completed','loop.tick') AND lifecycle_status IS NULL AND instruction_seq IS NULL)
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
INSERT INTO mcp_event_subscriptions(
  id,principal_id,project_id,event_name,target,secret_ciphertext,secret_digest,previous_secret_ciphertext,
  previous_secret_until,verified_at,expires_at,loop_interval_ms,loop_next_at)
  SELECT id,principal_id,CASE WHEN event_name<>'loop.tick' THEN project_id END,event_name,target,
    secret_ciphertext,secret_digest,previous_secret_ciphertext,previous_secret_until,verified_at,
    expires_at,loop_interval_ms,loop_next_at FROM mcp_event_subscriptions_0074;
INSERT INTO mcp_task_events(
  id,event_name,project_id,task_id,lease_id,activity_at,occurred_at,lifecycle_status,instruction_seq)
  SELECT id,event_name,CASE WHEN event_name<>'loop.tick' THEN project_id END,
    task_id,lease_id,activity_at,occurred_at,lifecycle_status,instruction_seq FROM mcp_task_events_0074;
INSERT INTO mcp_event_deliveries SELECT * FROM mcp_event_deliveries_0074;
DROP TABLE mcp_event_deliveries_0074;
DROP TABLE mcp_task_events_0074;
DROP TABLE mcp_event_subscriptions_0074;
CREATE INDEX mcp_event_subscriptions_filter ON mcp_event_subscriptions(project_id,event_name,expires_at);
CREATE INDEX mcp_event_subscriptions_expiry ON mcp_event_subscriptions(expires_at);
CREATE INDEX mcp_task_events_task_occurrence ON mcp_task_events(task_id,occurred_at);
CREATE INDEX mcp_task_events_retention ON mcp_task_events(occurred_at);
CREATE INDEX mcp_event_deliveries_due ON mcp_event_deliveries(status,due_at);
CREATE INDEX mcp_event_deliveries_subscription ON mcp_event_deliveries(subscription_id);
CREATE INDEX mcp_event_deliveries_claim ON mcp_event_deliveries(claim_id) WHERE claim_id IS NOT NULL;
CREATE INDEX mcp_event_subscriptions_loop_owner ON mcp_event_subscriptions(principal_id,target) WHERE event_name='loop.tick';
CREATE INDEX mcp_event_subscriptions_loop ON mcp_event_subscriptions(loop_next_at) WHERE event_name='loop.tick';
CREATE TRIGGER mcp_task_event_fanout AFTER INSERT ON mcp_task_events
WHEN NEW.event_name<>'loop.tick' BEGIN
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

-- The cursor advances only with a durable event and delivery for the one subscribed destination.
-- Renewal and unsubscribe use the same subscription, with no separate job to start or stop.
CREATE TRIGGER mcp_loop_tick AFTER UPDATE OF loop_next_at ON mcp_event_subscriptions
WHEN NEW.event_name='loop.tick' AND NEW.loop_interval_ms=OLD.loop_interval_ms
AND NEW.loop_next_at>OLD.loop_next_at AND NEW.verified_at=OLD.verified_at
AND NEW.expires_at=OLD.expires_at BEGIN
  INSERT INTO mcp_task_events(id,event_name,activity_at,occurred_at)
    VALUES (
      'loop_'||NEW.id||'_'||(NEW.loop_next_at-NEW.loop_interval_ms),
      'loop.tick',
      strftime('%Y-%m-%dT%H:%M:%fZ',(NEW.loop_next_at-NEW.loop_interval_ms)/1000.0,'unixepoch'),
      strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  INSERT INTO mcp_event_deliveries(event_id,subscription_id,due_at)
    VALUES ('loop_'||NEW.id||'_'||(NEW.loop_next_at-NEW.loop_interval_ms),NEW.id,unixepoch()*1000);
END;
