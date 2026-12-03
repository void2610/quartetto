-- 記憶の見直しの項目 (docs/design/memory-review.md)。整理役が作り、人間が Console で答える
CREATE TABLE memory_reviews (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('conflict', 'overlap', 'empty', 'instruction')),
  scope TEXT NOT NULL,
  title TEXT NOT NULL,
  why TEXT NOT NULL,
  memory_ids TEXT NOT NULL,
  proposal TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'applied', 'dismissed')),
  choice TEXT,
  instruction TEXT,
  selected_ids TEXT,
  agenda_id TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT,
  applied_at TEXT
);
CREATE INDEX memory_reviews_status ON memory_reviews(status, created_at);
