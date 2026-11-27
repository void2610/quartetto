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
  capacity INTEGER NOT NULL CHECK (capacity >= 1),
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
  max_concurrency INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrency >= 1),
  config TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  requires TEXT NOT NULL DEFAULT '[]',
  priority INTEGER NOT NULL DEFAULT 5 CHECK (priority BETWEEN 0 AND 9),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','in_progress','blocked','review','done','cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX tasks_status ON tasks(status);
CREATE INDEX tasks_project ON tasks(project_id);
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  executor_id TEXT NOT NULL REFERENCES executors(id),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','starting','running','waiting_input','review_ready','done','failed','cancelled')),
  status_reason TEXT,
  external_ref TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX runs_status ON runs(status);
CREATE INDEX runs_executor ON runs(executor_id, status);
CREATE INDEX runs_task ON runs(task_id);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT REFERENCES runs(id),
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX events_run ON events(run_id, seq);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  state TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, kind, ref)
);
CREATE INDEX artifacts_kind_state ON artifacts(kind, state);
CREATE TABLE utterances (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  text TEXT NOT NULL,
  classification TEXT
    CHECK (classification IS NULL OR classification IN ('decision','preference','correction','instruction','other')),
  classified_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX utterances_created ON utterances(created_at);
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision','preference','fact')),
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  utterance_id TEXT REFERENCES utterances(id),
  quote TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','deleted')),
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
  kind TEXT NOT NULL CHECK (kind IN ('question_to_human','waiting_on','followup','rule_candidate')),
  content TEXT NOT NULL,
  ref TEXT,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dropped')),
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
