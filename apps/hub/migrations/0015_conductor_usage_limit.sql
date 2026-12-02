-- Conductor が Claude の使用量の上限で止まっていることと戻る時刻を Console に出す。追加だけ (DP-01)
ALTER TABLE conductor_state ADD COLUMN usage_limit_until TEXT;
