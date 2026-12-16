-- Duet（Hub の外のエージェント）からの起動依頼の受付箱。
-- Duet は Cloudflare の接続から行を書くだけで、Worker を起動する権限は持たない。
-- Hub は人間がシークレットに置いた許可（DUET_START_GRANT）の範囲だけを起動依頼に移す。
CREATE TABLE duet_start_inbox (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'duet-*'),
  input TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','refused')),
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX duet_start_inbox_pending ON duet_start_inbox(status, created_at);
