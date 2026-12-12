-- 設定は1行に限定し、切り替えと同時に旧プライマリを元の優先順位に戻す。
CREATE TABLE primary_agent (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE
);

CREATE VIEW dispatch_agents AS
 SELECT a.*, a.id = (
   SELECT w.id FROM agents w WHERE w.kind <> 'conductor'
   ORDER BY (w.id = COALESCE((SELECT agent_id FROM primary_agent), '')) DESC,
            (w.kind = 'muse') DESC, w.sort_order, w.id LIMIT 1
 ) AS is_primary
 FROM agents a;
