-- 記憶の見直しの kind に stale (古くなった記憶) を足す。SQLite の CHECK は ALTER で変えられないため表を作り直す
ALTER TABLE memory_reviews RENAME TO memory_reviews_old;
CREATE TABLE memory_reviews (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('conflict', 'overlap', 'empty', 'stale', 'instruction')),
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
INSERT INTO memory_reviews SELECT id, kind, scope, title, why, memory_ids, proposal, status, choice, instruction, selected_ids, agenda_id, created_at, answered_at, applied_at FROM memory_reviews_old;
DROP TABLE memory_reviews_old;
CREATE INDEX memory_reviews_status ON memory_reviews(status, created_at);
