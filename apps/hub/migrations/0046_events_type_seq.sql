-- GET /v1/events?type=... を seq の昇順のまま読む (D1 の読み取り行数を抑える)
CREATE INDEX IF NOT EXISTS events_type_seq ON events(type, seq);
