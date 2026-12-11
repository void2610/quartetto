-- 種類が url の Diversion のコミットの URL を commit に移す (Console のレポートに並べない)
DELETE FROM artifacts
WHERE kind = 'url'
  AND ref LIKE 'https://app.diversion.dev/repo/%/commit/dv.commit.%'
  AND EXISTS (SELECT 1 FROM artifacts c WHERE c.kind = 'commit' AND c.ref = artifacts.ref);

UPDATE artifacts SET kind = 'commit'
WHERE kind = 'url'
  AND ref LIKE 'https://app.diversion.dev/repo/%/commit/dv.commit.%';
