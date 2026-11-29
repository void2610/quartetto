-- 返事を turn.step のたびに追記し、turn.complete で確定する (FIX-45, CN-25)。追加だけ (DP-01)
ALTER TABLE console_replies ADD COLUMN finalized_at TEXT;
