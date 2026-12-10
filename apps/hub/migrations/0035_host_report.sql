-- 台の報告が見つけた物の置き場所 (道具の名前ごと)。ラベルは hosts.labels に書く
ALTER TABLE hosts ADD COLUMN report TEXT;
