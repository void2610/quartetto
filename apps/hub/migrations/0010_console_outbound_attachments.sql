-- Conductor からの画像 (返事と判断のカードへの添付)。追加だけ (DP-01)
-- console_attachments を伝言専用から、持ち主 (message / reply / agenda) を持つ形へ広げる。
-- 既存の行は message として owner_id = message_id で埋める。
ALTER TABLE console_attachments ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'message';
ALTER TABLE console_attachments ADD COLUMN owner_id TEXT;
UPDATE console_attachments SET owner_id = message_id WHERE owner_id IS NULL;
CREATE INDEX idx_console_attachments_owner ON console_attachments (owner_id);
