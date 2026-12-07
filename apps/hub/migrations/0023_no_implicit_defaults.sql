-- Hub は動きを変える値を補わない。値の無い既存の行を、これまで補っていた値で埋め、
-- memories の列から DEFAULT を外す (書き込みは Hub がすべての列を明示する)。
-- projects・executors の列の DEFAULT は残す: 子の表 (tasks・leases・events・artifacts) から参照される
-- 親の表は、D1 (foreign_keys = 1 で切れない) では DROP したときの FK 違反がコミットまで残り、
-- 作り直せないため。Hub の INSERT はこれらの列をすべて明示し、API が値の無い書き込みを断る。
-- memories は自分自身からしか参照されないので、0016 と同じ手順で作り直せる
PRAGMA defer_foreign_keys = true;

-- --- projects.config: branch_policy (無ければ PR で main) と default_requires (無ければ []) ---
UPDATE projects SET config = json_set(config, '$.branch_policy', json('{"mode":"pr","base":"main"}'))
  WHERE json_type(config, '$.branch_policy') IS NULL;
UPDATE projects SET config = json_set(config, '$.default_requires', json('[]'))
  WHERE json_type(config, '$.default_requires') IS NULL;

-- --- executors.config: kind ごとにアダプターが補っていた値 ---
UPDATE executors SET config = json_set(config, '$.one_lease_per_project', json('false'))
  WHERE json_type(config, '$.one_lease_per_project') IS NULL;
UPDATE executors SET config = json_set(config, '$.platform', 'darwin')
  WHERE kind = 'claude-local' AND json_type(config, '$.platform') IS NULL;
UPDATE executors SET config = json_set(config, '$.repo_root', '~/Documents/GitHub')
  WHERE kind IN ('claude-local', 'muse', 'codex', 'antigravity') AND json_type(config, '$.repo_root') IS NULL;
UPDATE executors SET config = json_set(config, '$.ssh_host', 'mac-a')
  WHERE kind IN ('muse', 'codex', 'antigravity') AND json_type(config, '$.ssh_host') IS NULL;
UPDATE executors SET config = json_set(config, '$.mac_access', json('null'))
  WHERE kind = 'muse' AND json_type(config, '$.mac_access') IS NULL;
UPDATE executors SET config = json_set(config, '$.cli_path', 'codex')
  WHERE kind = 'codex' AND json_type(config, '$.cli_path') IS NULL;
UPDATE executors SET config = json_set(config, '$.cli_path', 'agy')
  WHERE kind = 'antigravity' AND json_type(config, '$.cli_path') IS NULL;
UPDATE executors SET config = json_set(config, '$.model', json('null'))
  WHERE kind IN ('codex', 'antigravity') AND json_type(config, '$.model') IS NULL;

-- --- executors.sort_order: 0022 のあとに作られて値の無い行を、これまでどおり末尾 (id の順) に置く ---
UPDATE executors
SET sort_order = 1000000 + (SELECT COUNT(*) FROM executors e2 WHERE e2.id <= executors.id) * 10
WHERE sort_order IS NULL;

-- --- memories: source_kind と status の DEFAULT を外す (0016 と同じ手順。rowid は FTS の対応のため引き継ぐ) ---
ALTER TABLE memories RENAME TO memories_old;
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision', 'preference', 'fact', 'lesson')),
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('human', 'system', 'external')),
  utterance_id TEXT REFERENCES utterances(id),
  quote TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'deleted')),
  supersedes TEXT REFERENCES memories(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT
);
INSERT INTO memories (rowid, id, scope, kind, content, source, source_kind, utterance_id, quote, status, supersedes, created_at, updated_at, last_used_at)
  SELECT rowid, id, scope, kind, content, source, source_kind, utterance_id, quote, status, supersedes, created_at, updated_at, last_used_at FROM memories_old;
DROP TABLE memories_old;
CREATE INDEX memories_scope ON memories(scope, status);
CREATE INDEX memories_status_created ON memories(status, created_at);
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
INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');
