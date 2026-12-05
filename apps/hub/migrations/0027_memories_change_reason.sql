-- 置き換え済み・消した記憶に、整理役が変えた理由を残す (docs/design/memory-review.md)
ALTER TABLE memories ADD COLUMN change_reason TEXT;
