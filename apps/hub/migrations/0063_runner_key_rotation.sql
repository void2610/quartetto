-- 管理者の招待を引き換えた瞬間に実行用の鍵を切り替え、新しい端末から作業先の確認を受け直す。
CREATE TRIGGER rotate_runner_key AFTER UPDATE OF redeemed_at ON connection_keys
WHEN NEW.role='runner' AND OLD.redeemed_at IS NULL AND NEW.redeemed_at IS NOT NULL
  AND NEW.revoked_at IS NULL AND NEW.key_hash IS NOT NULL
BEGIN
  UPDATE runner_nodes SET key_id=NEW.id,revision=revision+1,checked_at=NULL,health=NULL
    WHERE host_id=NEW.device AND pending_hash IS NULL;
END;
