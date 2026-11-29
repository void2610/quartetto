-- Console の伝言が Conductor の会話に入った時刻と、届けられなかった時刻 (追加だけ)
ALTER TABLE console_messages ADD COLUMN delivered_at TEXT;
ALTER TABLE console_messages ADD COLUMN delivery_failed_at TEXT;
