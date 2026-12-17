CREATE TABLE mcp_event_subscriptions (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL CHECK (event_name IN ('task.stalled','task.completed')),
  target TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  secret_digest TEXT NOT NULL,
  previous_secret_ciphertext TEXT,
  previous_secret_until INTEGER,
  verified_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mcp_event_subscriptions_filter
  ON mcp_event_subscriptions(project_id,event_name,expires_at);
CREATE INDEX mcp_event_subscriptions_expiry ON mcp_event_subscriptions(expires_at);

CREATE TABLE mcp_task_events (
  id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL CHECK (event_name IN ('task.stalled','task.completed')),
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  lease_id TEXT,
  activity_at TEXT,
  occurred_at TEXT NOT NULL,
  UNIQUE(event_name,lease_id,activity_at)
);
CREATE INDEX mcp_task_events_task_occurrence ON mcp_task_events(task_id,occurred_at);
CREATE INDEX mcp_task_events_retention ON mcp_task_events(occurred_at);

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
CREATE INDEX mcp_event_deliveries_due ON mcp_event_deliveries(status,due_at);
CREATE INDEX mcp_event_deliveries_subscription ON mcp_event_deliveries(subscription_id);

CREATE TRIGGER mcp_task_event_fanout
AFTER INSERT ON mcp_task_events
BEGIN
  INSERT INTO mcp_event_deliveries(event_id,subscription_id,due_at)
    SELECT NEW.id,id,unixepoch()*1000 FROM mcp_event_subscriptions
    WHERE project_id=NEW.project_id AND event_name=NEW.event_name AND expires_at>unixepoch()*1000;
END;

-- Worker reports can finish without closing the task. Only the Hub's persisted
-- transition into done produces a completion here, atomically with the state.
CREATE TRIGGER mcp_task_completed
AFTER UPDATE OF status ON tasks
WHEN OLD.status<>'done' AND NEW.status='done' AND NEW.project_id IS NOT NULL
BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,occurred_at)
    SELECT 'evt_'||lower(hex(randomblob(16))),'task.completed',NEW.project_id,NEW.id,NEW.updated_at
    WHERE EXISTS (
      SELECT 1 FROM mcp_event_subscriptions WHERE project_id=NEW.project_id
      AND event_name='task.completed' AND expires_at>unixepoch()*1000
    );
END;

CREATE INDEX mcp_event_deliveries_claim ON mcp_event_deliveries(claim_id) WHERE claim_id IS NOT NULL;

CREATE TABLE mcp_task_progress_samples (
  lease_id TEXT PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,
  progress_at TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX mcp_task_progress_expiry ON mcp_task_progress_samples(last_seen);
