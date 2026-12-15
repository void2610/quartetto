CREATE TABLE connection_keys (
  id TEXT PRIMARY KEY NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('hub','relay','runner','request')),
  device TEXT NOT NULL,
  invitation_hash TEXT UNIQUE,
  invitation_expires_at TEXT NOT NULL,
  key_hash TEXT UNIQUE,
  created_at TEXT NOT NULL,
  redeemed_at TEXT,
  revoked_at TEXT
);
CREATE INDEX connection_keys_device ON connection_keys(device, created_at);
