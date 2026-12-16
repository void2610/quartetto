ALTER TABLE runner_nodes ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;

-- 設定変更と同時に古いフォルダの検査結果を破棄する。
CREATE TRIGGER invalidate_runner_root AFTER UPDATE OF config ON hosts
WHEN json_extract(OLD.config,'$.repo_root') IS NOT json_extract(NEW.config,'$.repo_root')
  OR json_extract(OLD.config,'$.ssh_host') IS NOT json_extract(NEW.config,'$.ssh_host')
BEGIN
  UPDATE runner_nodes SET revision=revision+1,checked_at=NULL,health=NULL
    WHERE host_id=NEW.id AND enabled=1;
END;

-- 個別指定は変更した端末とプロジェクトだけ再確認する。
CREATE TRIGGER invalidate_project_workspace AFTER UPDATE OF config,repo,status ON projects
WHEN OLD.repo IS NOT NEW.repo OR OLD.status IS NOT NEW.status
  OR json_extract(OLD.config,'$.local') IS NOT json_extract(NEW.config,'$.local')
  OR json_extract(OLD.config,'$.repo_paths') IS NOT json_extract(NEW.config,'$.repo_paths')
BEGIN
  UPDATE runner_nodes SET revision=revision+1,health=json_remove(health,'$.projects."'||NEW.id||'"')
    WHERE enabled=1 AND (OLD.repo IS NOT NEW.repo OR OLD.status IS NOT NEW.status
      OR json_extract(OLD.config,'$.local') IS NOT json_extract(NEW.config,'$.local')
      OR json_extract(OLD.config,'$.repo_paths."'||host_id||'"') IS NOT json_extract(NEW.config,'$.repo_paths."'||host_id||'"'));
END;
