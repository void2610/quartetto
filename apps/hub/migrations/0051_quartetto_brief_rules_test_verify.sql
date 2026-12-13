-- quartetto のプロジェクトの決まり (config.brief_rules) のうち、
-- 「変えた所に関わるテストだけを流す」の文を、報告と push の前に
-- 全 workspace のテストを流す文に替える。ほかの決まりと順序はそのまま残す。
-- 指示書の組み立ては今までどおり config.brief_rules を読むだけである。
UPDATE projects
SET config = json_set(
  COALESCE(NULLIF(config, ''), '{}'),
  '$.brief_rules',
  json((
    SELECT json_group_array(value)
    FROM (
      SELECT
        CASE
          WHEN value LIKE '%変えた所に関わるテストだけ%'
            THEN 'pnpm verify は流さない（報告のコミットの CI は Conductor の側で流す）。代わりに、報告と push の前に pnpm test:verify（mods を含む全 workspace）を流す'
          ELSE value
        END AS value,
        key AS ord
      FROM json_each(
        CASE
          WHEN json_type(COALESCE(NULLIF(config, ''), '{}'), '$.brief_rules') = 'array'
            THEN json_extract(config, '$.brief_rules')
          ELSE '[]'
        END
      )
      WHERE type = 'text'
      UNION ALL
      SELECT
        'pnpm verify は流さない（報告のコミットの CI は Conductor の側で流す）。代わりに、報告と push の前に pnpm test:verify（mods を含む全 workspace）を流す',
        999999
      WHERE NOT EXISTS (
        SELECT 1
        FROM json_each(
          CASE
            WHEN json_type(COALESCE(NULLIF(config, ''), '{}'), '$.brief_rules') = 'array'
              THEN json_extract(config, '$.brief_rules')
            ELSE '[]'
          END
        )
        WHERE type = 'text'
          AND (value LIKE '%変えた所に関わるテストだけ%' OR value LIKE '%pnpm test:verify%')
      )
      ORDER BY ord
    )
  ))
)
WHERE id = 'quartetto' OR repo = 'sample-team/quartetto';
