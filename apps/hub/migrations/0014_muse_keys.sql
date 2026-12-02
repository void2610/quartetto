-- Muse 専用の鍵 (範囲つきトークン)。平文は発行時に1度だけ返し、ここには SHA-256 だけを置く
CREATE TABLE muse_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  hosts TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
