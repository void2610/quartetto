-- D1 の読み取り行数を抑える索引。どれも本番で全件読みになっていた問い合わせに合わせる
-- 起こしの回数・中継の鍵・証明書の発行の数え上げ (events を type と時刻で絞る)
CREATE INDEX IF NOT EXISTS events_type_created ON events(type, created_at);
-- Console の発言と返事の新しい順の一覧
CREATE INDEX IF NOT EXISTS console_replies_created ON console_replies(created_at);
CREATE INDEX IF NOT EXISTS console_replies_turn ON console_replies(turn_id);
CREATE INDEX IF NOT EXISTS console_messages_created ON console_messages(created_at);
