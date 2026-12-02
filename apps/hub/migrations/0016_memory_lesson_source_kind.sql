-- conductor-memory (3.1/3.4/3.5): kind に lesson を足し、出所の種別 source_kind を足す
-- SQLite の CHECK は ALTER で変えられないため表を作り直す。rowid は FTS の対応を保つため引き継ぐ
CREATE TABLE memories_new (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision', 'preference', 'fact', 'lesson')),
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  source_kind TEXT NOT NULL DEFAULT 'system' CHECK (source_kind IN ('human', 'system', 'external')),
  utterance_id TEXT REFERENCES utterances(id),
  quote TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted')),
  supersedes TEXT REFERENCES memories(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT
);
INSERT INTO memories_new (rowid, id, scope, kind, content, source, source_kind, utterance_id, quote, status, supersedes, created_at, updated_at, last_used_at)
  SELECT rowid, id, scope, kind, content, source, CASE WHEN source = 'user' THEN 'human' ELSE 'system' END, utterance_id, quote, status, supersedes, created_at, updated_at, last_used_at FROM memories;
DROP TABLE memories;
ALTER TABLE memories_new RENAME TO memories;
CREATE INDEX memories_scope ON memories(scope, status);
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, quote) VALUES (new.rowid, new.content, new.quote);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, quote) VALUES ('delete', old.rowid, old.content, old.quote);
END;
INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');
