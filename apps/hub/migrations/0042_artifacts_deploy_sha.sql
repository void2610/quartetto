-- デプロイの記録が入ったとき、その記録が含むコミットを持つタスクだけを決め直すための索引。
-- 成果物の data.deploy.sha で引く。kind='commit' の行だけを対象にする部分索引
CREATE INDEX IF NOT EXISTS artifacts_deploy_sha
  ON artifacts (json_extract(data, '$.deploy.sha'))
  WHERE kind = 'commit';

-- デプロイ待ちのタスクを古い順に引く (GET /v1/deploys)。status だけの索引だと並べ替えで全体を読む
CREATE INDEX IF NOT EXISTS tasks_status_updated ON tasks (status, updated_at);
