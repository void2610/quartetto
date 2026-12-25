-- PR の head と CI の有無は data の中にあるため、式の索引で引く
CREATE INDEX artifacts_pr_head_sha
  ON artifacts (json_extract(data, '$.head_sha'), json_extract(data, '$.repo'))
  WHERE kind = 'pr';
CREATE INDEX artifacts_pr_repo_ci
  ON artifacts (json_extract(data, '$.repo'), json_extract(data, '$.ci'))
  WHERE kind = 'pr';

-- 部分索引では poll の問い合わせが索引を使わず表全体を読んだため、通常の索引にする
DROP INDEX host_restarts_open;
CREATE INDEX host_restarts_open ON host_restarts (host_id, status, created_at);
