-- data を書き直すと data の式の索引まで書くため列だけ足し、古い data.synced_at は読むときに読み替える
ALTER TABLE artifacts ADD COLUMN synced_at TEXT;
