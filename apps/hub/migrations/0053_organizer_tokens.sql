-- 整理役の短い命のトークンは平文を置かず、SHA-256 だけを持つ
CREATE TABLE organizer_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE,
  lease_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  redeem_code_hash TEXT UNIQUE,
  redeemed_at TEXT,
  created_at TEXT NOT NULL
);
