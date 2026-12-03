-- Console の記憶の画面は status で絞って新しい順に引くので、scope が先頭の索引では全件読みになる
CREATE INDEX IF NOT EXISTS memories_status_created ON memories(status, created_at);
