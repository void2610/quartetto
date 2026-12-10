-- 作業の条件を台の報告と同じ言葉にする。入っている物は tool:<名前> (docs/design/agents-hosts.md)
UPDATE projects SET config = json_set(config, '$.default_requires', json((
  SELECT json_group_array(CASE WHEN r.value IN ('unity', 'unreal', 'xcode') THEN 'tool:' || r.value ELSE r.value END)
  FROM json_each(projects.config, '$.default_requires') r
)))
WHERE json_type(config, '$.default_requires') = 'array'
  AND EXISTS (SELECT 1 FROM json_each(projects.config, '$.default_requires') r WHERE r.value IN ('unity', 'unreal', 'xcode'));
