-- 案A の段2: executors の影の行の値を agents へ寄せ、API 提供先 (providers) の表を作る。
-- 読む側のコードはまだ executors と提供元エージェントを読むので、配り先の結果は変わらない。
-- 提供元エージェントと影の行を消すのは段3 (0044)。
PRAGMA defer_foreign_keys = true;

-- (a) 影の行の値を agents へ寄せる (enabled は AND、上限は小さい方、pool は影の行が正)。
-- 影の行の無いエージェントは、エージェント側の値をそのまま残す
UPDATE agents SET
  enabled = CASE WHEN enabled = 1 AND (
    NOT EXISTS (SELECT 1 FROM executors e WHERE e.agent_id = agents.id)
    OR EXISTS (SELECT 1 FROM executors e WHERE e.agent_id = agents.id AND e.enabled = 1)
  ) THEN 1 ELSE 0 END,
  pool_id = COALESCE(
    (SELECT e.pool_id FROM executors e WHERE e.agent_id = agents.id ORDER BY e.id LIMIT 1),
    pool_id),
  max_concurrency = CASE
    WHEN max_concurrency IS NULL THEN
      (SELECT MIN(e.max_concurrency) FROM executors e WHERE e.agent_id = agents.id)
    WHEN (SELECT MIN(e.max_concurrency) FROM executors e WHERE e.agent_id = agents.id) IS NULL
      THEN max_concurrency
    ELSE MIN(max_concurrency,
      (SELECT MIN(e.max_concurrency) FROM executors e WHERE e.agent_id = agents.id))
  END;

-- (b) agent の無い影の行が残っていれば、エージェントの行を作る (kind の読み替え)
INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
SELECT e.id,
  CASE e.kind WHEN 'claude-local' THEN 'claude' WHEN 'claude-cloud' THEN 'claude' ELSE e.kind END,
  e.name, e.pool_id,
  CASE e.kind WHEN 'muse' THEN '["reach:ssh"]' WHEN 'conductor' THEN '[]' ELSE '["tool:claude"]' END,
  e.capabilities, e.max_concurrency,
  CASE e.kind
    WHEN 'conductor' THEN json_object('relay_host', e.host_id)
    WHEN 'muse' THEN json_object('control_host', e.host_id)
    ELSE '{}'
  END,
  e.enabled, COALESCE(e.sort_order, 0),
  e.created_at, e.updated_at
FROM executors e
WHERE e.agent_id IS NULL AND e.kind IN ('claude-local', 'claude-cloud', 'claude-api', 'muse', 'conductor', 'antigravity', 'codex')
ON CONFLICT(id) DO NOTHING;
UPDATE executors SET agent_id = id WHERE agent_id IS NULL
  AND EXISTS (SELECT 1 FROM agents a WHERE a.id = executors.id);

-- (c) lease の agent_id / host_id の埋め直し (古い lease の保険)
UPDATE leases SET
  agent_id = COALESCE(agent_id, (SELECT e.agent_id FROM executors e WHERE e.id = leases.executor_id)),
  host_id = COALESCE(host_id, (SELECT e.host_id FROM executors e WHERE e.id = leases.executor_id));

-- (d) providers 表と、提供元の行の移し替え。
-- pool_id と max_concurrency は提供先ごとに持つ (Anthropic のクレジットと無料の提供元は別の財布で、
-- 同時に動かせる数も提供元ごとに効かせる)
CREATE TABLE providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pool_id TEXT REFERENCES pools(id),
  base_url TEXT,
  auth_env TEXT NOT NULL CHECK (auth_env IN ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN')),
  api_key_file TEXT NOT NULL,
  model TEXT,
  max_concurrency INTEGER CHECK (max_concurrency IS NULL OR max_concurrency >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE leases ADD COLUMN provider_id TEXT REFERENCES providers(id);
CREATE INDEX leases_provider_active ON leases(status, provider_id);
-- リソース画面の提供先ごとの使用数と最後に使った時刻を、lease 全体を読まずに引く
CREATE INDEX leases_provider_used ON leases(provider_id, acquired_at);

-- claude-api の行は anthropic、claude-api-tokenharbor は tokenharbor、のように移す。
-- 優先の順は、いまのエージェントの sort_order の相対順を保って振り直す
INSERT INTO providers (id, name, pool_id, base_url, auth_env, api_key_file, model, max_concurrency, enabled, sort_order, created_at, updated_at)
SELECT
  CASE WHEN a.id = 'claude-api' THEN 'anthropic'
       WHEN a.id LIKE 'claude-api-%' THEN substr(a.id, length('claude-api-') + 1)
       ELSE a.id END,
  a.name,
  a.pool_id,
  json_extract(a.config, '$.base_url'),
  CASE WHEN json_extract(a.config, '$.auth_env') IN ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN')
       THEN json_extract(a.config, '$.auth_env') ELSE 'ANTHROPIC_API_KEY' END,
  COALESCE(json_extract(a.config, '$.api_key_file'), ''),
  json_extract(a.config, '$.model'),
  a.max_concurrency,
  a.enabled,
  ROW_NUMBER() OVER (ORDER BY a.sort_order, a.id) * 10,
  a.created_at, a.updated_at
FROM agents a WHERE a.kind = 'claude-api'
ON CONFLICT(id) DO NOTHING;

-- 動いている・終わった lease の提供先を残し、エージェントは claude-api の 1 つに寄せる
-- (claude-api の行がまだ無い場合は段3で作ってから寄せる)
UPDATE leases SET provider_id =
  CASE WHEN agent_id = 'claude-api' THEN 'anthropic'
       WHEN agent_id LIKE 'claude-api-%' THEN substr(agent_id, length('claude-api-') + 1)
       ELSE agent_id END
WHERE agent_id IN (SELECT id FROM agents WHERE kind = 'claude-api')
  AND EXISTS (SELECT 1 FROM providers p WHERE p.id =
    CASE WHEN leases.agent_id = 'claude-api' THEN 'anthropic'
         WHEN leases.agent_id LIKE 'claude-api-%' THEN substr(leases.agent_id, length('claude-api-') + 1)
         ELSE leases.agent_id END);
UPDATE leases SET agent_id = 'claude-api'
WHERE agent_id IN (SELECT id FROM agents WHERE kind = 'claude-api')
  AND EXISTS (SELECT 1 FROM agents c WHERE c.id = 'claude-api');
