-- data を書き直すと data の式の索引まで書くため、突き合わせ時刻は列に移す (値はそのまま移す)
ALTER TABLE artifacts ADD COLUMN synced_at TEXT;
UPDATE artifacts
  SET synced_at = json_extract(data, '$.synced_at'),
      data = json_remove(data, '$.synced_at')
  WHERE kind = 'pr' AND json_extract(data, '$.synced_at') IS NOT NULL;
