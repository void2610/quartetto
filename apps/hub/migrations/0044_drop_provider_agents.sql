-- 案A の段3: 提供元エージェントと影の行を消し、Claude API エージェントを 1 行に寄せる。
-- 配り先と lease 作成はこの段で agents + providers 起点に切り替わる。
-- ほかのエージェントの影の行と leases.executor_id は互換のため残し、段6で落とす
PRAGMA defer_foreign_keys = true;

-- claude-api の行が無ければ作る (提供元だけが先にあった場合)
INSERT INTO agents (id, kind, name, pool_id, needs, abilities, max_concurrency, config, enabled, sort_order, created_at, updated_at)
SELECT 'claude-api', 'claude-api', 'Claude API', NULL,
  '["tool:claude","os:macos"]', '["coding","see:image"]', NULL,
  json_object('cli_path', COALESCE(json_extract(a.config, '$.cli_path'), 'claude')),
  MAX(a.enabled), MIN(a.sort_order), MIN(a.created_at), MAX(a.updated_at)
FROM agents a WHERE a.kind = 'claude-api'
  AND NOT EXISTS (SELECT 1 FROM agents c WHERE c.id = 'claude-api')
HAVING COUNT(*) > 0;

-- lease の寄せ直し (0043 で claude-api の行が無くて寄せられなかった分)
UPDATE leases SET provider_id =
  CASE WHEN agent_id = 'claude-api' THEN 'anthropic'
       WHEN agent_id LIKE 'claude-api-%' THEN substr(agent_id, length('claude-api-') + 1)
       ELSE agent_id END
WHERE provider_id IS NULL
  AND agent_id IN (SELECT id FROM agents WHERE kind = 'claude-api')
  AND EXISTS (SELECT 1 FROM providers p WHERE p.id =
    CASE WHEN leases.agent_id = 'claude-api' THEN 'anthropic'
         WHEN leases.agent_id LIKE 'claude-api-%' THEN substr(leases.agent_id, length('claude-api-') + 1)
         ELSE leases.agent_id END);
UPDATE leases SET agent_id = 'claude-api'
WHERE agent_id IN (SELECT id FROM agents WHERE kind = 'claude-api' AND id <> 'claude-api');

-- Claude API エージェントは 1 行。鍵の条件は提供先が持ち、枠と上限も提供先ごとに効かせるので、
-- needs は tool:claude と os:macos だけ、config は cli_path だけ、pool と上限は null にする。
-- 使う／使わないと優先の順は、提供元エージェント全体の値を引き継ぐ
UPDATE agents SET
  needs = '["tool:claude","os:macos"]',
  config = json_object('cli_path', COALESCE(json_extract(config, '$.cli_path'), 'claude')),
  pool_id = NULL,
  max_concurrency = NULL,
  enabled = COALESCE(
    (SELECT MAX(a.enabled) FROM agents a WHERE a.kind = 'claude-api'), enabled),
  sort_order = COALESCE(
    (SELECT MIN(a.sort_order) FROM agents a WHERE a.kind = 'claude-api'), sort_order)
WHERE id = 'claude-api' AND kind = 'claude-api';

-- lease の executor_id は影の行への参照として残るので、提供元の影を消す前に claude-api へ寄せる。
-- claude-api の影が無ければ作る
INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, agent_id, host_id, created_at, updated_at)
SELECT a.id, a.kind, a.name, NULL, a.abilities, NULL, '{"one_lease_per_project":false}',
  1, a.sort_order, a.id, NULL, a.created_at, a.updated_at
FROM agents a WHERE a.id = 'claude-api'
ON CONFLICT(id) DO UPDATE SET agent_id = COALESCE(executors.agent_id, excluded.agent_id);
UPDATE leases SET executor_id = 'claude-api'
WHERE executor_id IN (
  SELECT e.id FROM executors e
  JOIN agents a ON a.id = e.agent_id
  WHERE a.kind = 'claude-api' AND a.id <> 'claude-api');

-- 提供元エージェントと、その影の行を消す
DELETE FROM executors
WHERE agent_id IN (SELECT id FROM agents WHERE kind = 'claude-api' AND id <> 'claude-api');
DELETE FROM agents WHERE kind = 'claude-api' AND id <> 'claude-api';
