-- 自動で選ばれている担当も保存し、設定済みの担当は無効でも維持する。
INSERT OR IGNORE INTO primary_agent (singleton, agent_id)
 SELECT 1, id FROM dispatch_agents WHERE is_primary = 1;

DROP VIEW dispatch_agents;
CREATE VIEW dispatch_agents AS
 SELECT a.*, EXISTS (
   SELECT 1 FROM primary_agent p WHERE p.agent_id = a.id AND a.kind <> 'conductor'
 ) AS is_primary
 FROM agents a;
