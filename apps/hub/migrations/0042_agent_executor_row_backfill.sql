-- エージェントの行 1 行には同じ id の実行先の行 (agent_id = その id) が 1 行ある
-- (docs/design/agents-hosts.md)。候補と lease は実行先の行を起点にするので、
-- 行を持たないエージェントは候補に出ない。PUT /v1/agents/:id が今後は一緒に書くので、
-- ここでは既にある行のうち実行先の行を持たないものだけを一度だけ補う (0037 と同じ形)
INSERT INTO executors (id, kind, name, pool_id, capabilities, max_concurrency, config, enabled, sort_order, created_at, updated_at, agent_id, host_id)
SELECT a.id,
  CASE a.kind WHEN 'claude' THEN 'claude-local' ELSE a.kind END,
  a.name, a.pool_id, a.abilities, a.max_concurrency, '{"one_lease_per_project":false}', a.enabled,
  a.sort_order,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), a.id, NULL
FROM agents a
WHERE NOT EXISTS (SELECT 1 FROM executors e WHERE e.id = a.id);
