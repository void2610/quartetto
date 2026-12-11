-- 押してもサービスの入口が開くだけの成果物 (Diversion の入口・コミット以外の URL、muse.ai などの入口) を消す
-- D1 は LIKE の型の長さに上限があるので、頭の一致と instr で選ぶ
DELETE FROM artifacts
WHERE kind <> 'commit'
  AND substr(ref, 1, 25) = 'https://app.diversion.dev'
  AND instr(ref, '/commit/dv.commit.') = 0;

DELETE FROM artifacts
WHERE ref IN (
  'https://muse.ai', 'https://muse.ai/',
  'https://github.com', 'https://github.com/',
  'https://claude.ai', 'https://claude.ai/',
  'https://diversion.dev', 'https://diversion.dev/',
  'https://www.diversion.dev', 'https://www.diversion.dev/'
);
