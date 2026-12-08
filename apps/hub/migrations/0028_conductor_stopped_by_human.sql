-- 人間が Console で Conductor を終了した時刻。終了中は発言で起こし直さない (docs/operations.md)
ALTER TABLE conductor_state ADD COLUMN stopped_by_human_at TEXT;
