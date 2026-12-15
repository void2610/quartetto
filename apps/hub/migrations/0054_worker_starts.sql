CREATE TABLE worker_starts (
  request_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  input TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','starting','running','held','failed','finished')),
  reason TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  host_id TEXT,
  lease_id TEXT UNIQUE REFERENCES leases(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX worker_starts_queue ON worker_starts(status, updated_at);
CREATE INDEX worker_starts_owner ON worker_starts(host_id, status);
