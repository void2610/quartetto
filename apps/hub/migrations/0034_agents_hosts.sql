-- エージェントと台 (docs/design/agents-hosts.md)。組めるかは表に持たず、needs ⊆ labels で計算する
PRAGMA defer_foreign_keys = true;

CREATE TABLE hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  start TEXT NOT NULL CHECK (start IN ('relay', 'container')),
  labels TEXT NOT NULL,
  labels_reported_at TEXT,
  max_concurrency INTEGER CHECK (max_concurrency IS NULL OR max_concurrency >= 1),
  one_lease_per_project INTEGER NOT NULL CHECK (one_lease_per_project IN (0, 1)),
  access_policy TEXT,
  config TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  pool_id TEXT REFERENCES pools(id),
  needs TEXT NOT NULL,
  abilities TEXT NOT NULL,
  max_concurrency INTEGER CHECK (max_concurrency IS NULL OR max_concurrency >= 1),
  config TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE executors ADD COLUMN agent_id TEXT REFERENCES agents(id);
ALTER TABLE executors ADD COLUMN host_id TEXT REFERENCES hosts(id);
ALTER TABLE leases ADD COLUMN agent_id TEXT REFERENCES agents(id);
ALTER TABLE leases ADD COLUMN host_id TEXT REFERENCES hosts(id);
CREATE INDEX leases_host_active ON leases(status, host_id, project_id);
CREATE INDEX leases_agent_active ON leases(status, agent_id);

-- claude-local の行は中継で入る台、claude-cloud の行は作業ごとに入れ物を作る台になる
INSERT INTO hosts (id, name, start, labels, labels_reported_at, max_concurrency, one_lease_per_project, access_policy, config, enabled, sort_order, created_at, updated_at)
SELECT e.id, e.name, 'relay',
  (SELECT json_group_array(l) FROM (
     SELECT value AS l FROM json_each(e.capabilities) WHERE value LIKE 'os:%'
     UNION ALL SELECT 'tool:' || value FROM json_each(e.capabilities) WHERE value IN ('unity', 'xcode', 'unreal')
     UNION ALL SELECT 'tool:claude'
     UNION ALL SELECT 'reach:ssh')),
  NULL, e.max_concurrency,
  CASE WHEN json_extract(e.config, '$.one_lease_per_project') THEN 1 ELSE 0 END,
  (SELECT json_extract(m.config, '$.mac_access') FROM executors m WHERE m.kind = 'muse' ORDER BY m.id LIMIT 1),
  json_remove(e.config, '$.one_lease_per_project', '$.bridge_environment_ids'),
  e.enabled, COALESCE(e.sort_order, 0), e.created_at, e.updated_at
FROM executors e WHERE e.kind = 'claude-local';

INSERT INTO hosts (id, name, start, labels, labels_reported_at, max_concurrency, one_lease_per_project, access_policy, config, enabled, sort_order, created_at, updated_at)
SELECT e.id, e.name, 'container',
  (SELECT json_group_array(l) FROM (
     SELECT value AS l FROM json_each(e.capabilities) WHERE value LIKE 'os:%'
     UNION ALL SELECT 'tool:claude')),
  NULL, e.max_concurrency,
  CASE WHEN json_extract(e.config, '$.one_lease_per_project') THEN 1 ELSE 0 END,
  NULL,
  json_remove(e.config, '$.one_lease_per_project'),
  e.enabled, COALESCE(e.sort_order, 0), e.created_at, e.updated_at
FROM executors e WHERE e.kind = 'claude-cloud';

-- エージェント：Conductor と Claude は Claude の契約枠を分け合う。Muse は Muse の契約枠
INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
SELECT 'conductor', 'conductor', 'Conductor',
  COALESCE(e.pool_id, (SELECT c.pool_id FROM executors c WHERE c.kind = 'claude-local' AND c.pool_id IS NOT NULL ORDER BY c.id LIMIT 1)),
  '["tool:claude"]', '["coding","see:image","send:midway","out:artifact"]', NULL,
  json_object('relay_host', json_extract(e.config, '$.relay_host')),
  e.enabled, COALESCE(e.sort_order, 0), e.created_at, e.updated_at
FROM executors e WHERE e.kind = 'conductor' ORDER BY e.id LIMIT 1;

INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
SELECT 'claude', 'claude', 'Claude', MIN(e.pool_id),
  '["tool:claude"]', '["coding","see:image","send:midway","out:artifact"]', NULL, '{}',
  MAX(e.enabled), MIN(COALESCE(e.sort_order, 0)), MIN(e.created_at), MAX(e.updated_at)
FROM executors e WHERE e.kind IN ('claude-local', 'claude-cloud') HAVING COUNT(*) > 0;

INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
SELECT 'claude-api', 'claude-api', 'Claude API', e.pool_id,
  '["tool:claude"]', '["coding","see:image"]', e.max_concurrency,
  json_object('api_key_file', json_extract(e.config, '$.api_key_file'),
              'cli_path', json_extract(e.config, '$.cli_path'),
              'model', json_extract(e.config, '$.model')),
  e.enabled, COALESCE(e.sort_order, 0), e.created_at, e.updated_at
FROM executors e WHERE e.kind = 'claude-api' ORDER BY e.id LIMIT 1;

INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
SELECT 'muse', 'muse', 'Muse',
  COALESCE(e.pool_id, (SELECT p.id FROM pools p WHERE p.id = 'muse-subscription')),
  '["reach:ssh"]', '["coding","agent:muse","send:midway"]', e.max_concurrency,
  json_object('control_host',
    (SELECT h.id FROM hosts h WHERE json_extract(h.config, '$.ssh_host') = json_extract(e.config, '$.ssh_host') ORDER BY h.id LIMIT 1)),
  e.enabled, COALESCE(e.sort_order, 0), e.created_at, e.updated_at
FROM executors e WHERE e.kind = 'muse' ORDER BY e.id LIMIT 1;

-- いまの実行先の行がどのエージェントとどの台か。Muse は台が決まらないので lease ごとに受ける
UPDATE executors SET agent_id = 'claude', host_id = id WHERE kind IN ('claude-local', 'claude-cloud');
UPDATE executors SET agent_id = 'claude-api',
  host_id = (SELECT h.id FROM hosts h WHERE json_extract(h.config, '$.ssh_host') = json_extract(executors.config, '$.ssh_host') ORDER BY h.id LIMIT 1)
  WHERE kind = 'claude-api' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = 'claude-api');
UPDATE executors SET agent_id = 'conductor',
  host_id = (SELECT h.id FROM hosts h WHERE h.id = json_extract(executors.config, '$.relay_host'))
  WHERE kind = 'conductor' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = 'conductor');
UPDATE executors SET agent_id = 'muse' WHERE kind = 'muse' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = 'muse');

UPDATE leases SET
  agent_id = (SELECT e.agent_id FROM executors e WHERE e.id = leases.executor_id),
  host_id = COALESCE(
    (SELECT e.host_id FROM executors e WHERE e.id = leases.executor_id),
    (SELECT h.id FROM hosts h JOIN tasks t ON t.id = leases.task_id WHERE h.id = json_extract(t.data, '$.host')));
