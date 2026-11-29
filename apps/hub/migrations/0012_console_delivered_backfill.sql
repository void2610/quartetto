-- 0011 より前の伝言は届いた時刻の記録が無く、Console で全部「まだ届いていません」と出るため、受け取った時刻で埋める
UPDATE console_messages SET delivered_at = picked_at
WHERE delivered_at IS NULL AND delivery_failed_at IS NULL AND picked_at IS NOT NULL
  AND created_at < '2026-11-29T21:20:00.000Z';
