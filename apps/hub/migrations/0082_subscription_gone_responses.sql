-- 届け先が無い応答 (404/410) が成功を挟まず続いた回数。成功したときだけ 0 に戻す
ALTER TABLE mcp_event_subscriptions
  ADD COLUMN gone_response_count INTEGER NOT NULL DEFAULT 0 CHECK (gone_response_count >= 0);
