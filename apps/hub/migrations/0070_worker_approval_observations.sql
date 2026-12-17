-- Runner の保留報告の控え。カードの権限や人の承認そのものではない。
CREATE TABLE worker_approval_observations (
  request_id TEXT PRIMARY KEY NOT NULL REFERENCES worker_starts(request_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  start_version INTEGER NOT NULL CHECK (start_version > 0),
  observed_at TEXT NOT NULL
);
