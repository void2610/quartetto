-- Quartetto Hub のスキーマ (6.3)
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT,
  config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE pools (
  id TEXT PRIMARY KEY,
  capacity INTEGER CHECK (capacity IS NULL OR capacity >= 1),
  paused_until TEXT,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE executors (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  pool_id TEXT REFERENCES pools(id),
  capabilities TEXT NOT NULL DEFAULT '[]',
  max_concurrency INTEGER CHECK (max_concurrency IS NULL OR max_concurrency >= 1),
  config TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  parent_id TEXT REFERENCES tasks(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  notes TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX tasks_status ON tasks(status);
CREATE INDEX tasks_project ON tasks(project_id);
CREATE INDEX tasks_parent ON tasks(parent_id);
CREATE TABLE leases (
  id TEXT PRIMARY KEY,
  executor_id TEXT NOT NULL REFERENCES executors(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT REFERENCES tasks(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  external_ref TEXT NOT NULL DEFAULT '{}',
  acquired_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  released_at TEXT,
  release_reason TEXT
);
CREATE INDEX leases_active ON leases(status, executor_id, project_id);
CREATE INDEX leases_task ON leases(task_id);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT REFERENCES tasks(id),
  lease_id TEXT REFERENCES leases(id),
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX events_task ON events(task_id, seq);
CREATE INDEX events_lease ON events(lease_id, seq);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  lease_id TEXT REFERENCES leases(id),
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  state TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (kind, ref)
);
CREATE INDEX artifacts_kind_state ON artifacts(kind, state);
CREATE INDEX artifacts_task ON artifacts(task_id);
CREATE TABLE utterances (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  text TEXT NOT NULL,
  classification TEXT
    CHECK (classification IS NULL OR classification IN ('decision', 'preference', 'correction', 'instruction', 'other')),
  classified_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX utterances_created ON utterances(created_at);
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision', 'preference', 'fact')),
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  utterance_id TEXT REFERENCES utterances(id),
  quote TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted')),
  supersedes TEXT REFERENCES memories(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX memories_scope ON memories(scope, status);
CREATE VIRTUAL TABLE memories_fts USING fts5(content, quote, content='memories', content_rowid='rowid', tokenize='trigram');
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, quote) VALUES (new.rowid, new.content, new.quote);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, quote) VALUES ('delete', old.rowid, old.content, old.quote);
END;
CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, quote) VALUES ('delete', old.rowid, old.content, old.quote);
  INSERT INTO memories_fts(rowid, content, quote) VALUES (new.rowid, new.content, new.quote);
END;
CREATE TABLE agenda (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('question_to_human', 'waiting_on', 'followup', 'rule_candidate')),
  content TEXT NOT NULL,
  ref TEXT,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dropped')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX agenda_status ON agenda(status, due_at);
CREATE TABLE journal (
  date TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  refs TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE idempotency (
  key TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL
);
