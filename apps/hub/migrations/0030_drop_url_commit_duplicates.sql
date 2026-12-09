-- 同じタスクに同じ ref の commit があるため 0029 で直せなかった、種類が url の GitHub のコミットの URL を消す
DELETE FROM artifacts
WHERE kind = 'url'
  AND ref LIKE 'https://github.com/%/commit/%'
  AND EXISTS (
    SELECT 1 FROM artifacts a2
    WHERE a2.kind = 'commit' AND a2.ref = artifacts.ref AND a2.task_id IS artifacts.task_id
  );
