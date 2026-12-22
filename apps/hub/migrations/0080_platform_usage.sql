-- Hub を置いている Cloudflare の1日ごとの使用量。Monitor が書き、Console が読む
CREATE TABLE platform_usage (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  days TEXT NOT NULL,
  measured_at TEXT NOT NULL
);
