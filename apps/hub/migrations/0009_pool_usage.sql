-- Claude の契約枠の使用量 (5時間・1週間の窓)。Conductor の mod が測って書く
ALTER TABLE pools ADD COLUMN usage TEXT;
