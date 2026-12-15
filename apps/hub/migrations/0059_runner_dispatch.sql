-- 再試行では旧 lease の結果を残し、同時進行だけを禁止する。
CREATE TABLE worker_starts_next (
  request_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  input TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','starting','running','held','failed','finished')),
  reason TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  host_id TEXT,
  lease_id TEXT UNIQUE REFERENCES leases(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  control TEXT CHECK(control IN ('cancel','close','interrupt')),
  branch_override TEXT,
  previous_lease_id TEXT REFERENCES leases(id)
);
INSERT INTO worker_starts_next(request_id,task_id,input,status,reason,version,result,host_id,lease_id,created_at,updated_at)
  SELECT request_id,task_id,input,status,reason,version,result,host_id,lease_id,created_at,updated_at FROM worker_starts;
DROP TABLE worker_starts;
ALTER TABLE worker_starts_next RENAME TO worker_starts;
CREATE UNIQUE INDEX worker_starts_active ON worker_starts(task_id) WHERE status IN ('queued','starting','running','held');
CREATE INDEX worker_starts_history ON worker_starts(task_id,created_at DESC);
CREATE INDEX worker_starts_queue ON worker_starts(status,updated_at);
CREATE INDEX worker_starts_owner ON worker_starts(host_id,status);
CREATE UNIQUE INDEX worker_starts_reuse ON worker_starts(previous_lease_id) WHERE previous_lease_id IS NOT NULL;
