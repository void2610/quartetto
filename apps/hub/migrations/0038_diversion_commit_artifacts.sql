-- 種類が url の Diversion のコミットの URL を commit に移す (Console のレポートに並べない)
-- D1 は LIKE の型の長さに上限があるので、頭の一致と instr で選ぶ
DELETE FROM artifacts
WHERE kind = 'url'
  AND substr(ref, 1, 31) = 'https://app.diversion.dev/repo/'
  AND instr(ref, '/commit/dv.commit.') > 0
  AND EXISTS (SELECT 1 FROM artifacts c WHERE c.kind = 'commit' AND c.ref = artifacts.ref);

UPDATE artifacts SET kind = 'commit'
WHERE kind = 'url'
  AND substr(ref, 1, 31) = 'https://app.diversion.dev/repo/'
  AND instr(ref, '/commit/dv.commit.') > 0;
