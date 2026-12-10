-- Claude と Claude API の組の行 (エージェント×台) を、エージェントごとの 1 行にまとめる (docs/design/agents-hosts.md)
-- 台は lease ごとに受け、組めるかは needs ⊆ labels で計算する。台の数の決まりは台の行が持つので、行では同じプロジェクトを縛らない
PRAGMA defer_foreign_keys = true;

INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at, agent_id, host_id)
SELECT a.id,
  CASE a.kind WHEN 'claude' THEN 'claude-local' ELSE a.kind END,
  a.name, a.pool_id, a.abilities, a.max_concurrency, '{"one_lease_per_project":false}', a.enabled,
  COALESCE((SELECT MIN(e.sort_order) FROM executors e WHERE e.agent_id = a.id), a.sort_order),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), a.id, NULL
FROM agents a
WHERE a.kind IN ('claude', 'claude-api') AND NOT EXISTS (SELECT 1 FROM executors e WHERE e.id = a.id);

-- 古い lease は agent_id・host_id を持っているので、行をエージェントの行へ読み替える
UPDATE leases SET executor_id = agent_id
WHERE agent_id IN (SELECT id FROM agents WHERE kind IN ('claude', 'claude-api'))
  AND executor_id <> agent_id;

DELETE FROM executors
WHERE host_id IS NOT NULL
  AND agent_id IN (SELECT id FROM agents WHERE kind IN ('claude', 'claude-api'));

-- Claude API の鍵は台の claude-sdk-chat の設定から macOS の plutil で読むので、鍵のある Mac (台の報告の key:anthropic-api) にだけ組む
UPDATE agents SET needs = json_insert(needs, '$[#]', 'key:anthropic-api')
WHERE kind = 'claude-api'
  AND NOT EXISTS (SELECT 1 FROM json_each(agents.needs) WHERE value = 'key:anthropic-api');
UPDATE agents SET needs = json_insert(needs, '$[#]', 'os:macos')
WHERE kind = 'claude-api'
  AND NOT EXISTS (SELECT 1 FROM json_each(agents.needs) WHERE value = 'os:macos');
