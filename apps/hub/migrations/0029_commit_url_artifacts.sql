-- 種類が url で登録された GitHub のコミットの URL を commit に直す (同じ ref の commit が既にあれば残す)
UPDATE artifacts SET kind = 'commit'
WHERE kind = 'url'
  AND ref LIKE 'https://github.com/%/commit/%'
  AND NOT EXISTS (
    SELECT 1 FROM artifacts a2 WHERE a2.kind = 'commit' AND a2.ref = artifacts.ref
  );
