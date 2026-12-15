-- CLI に渡した後の受領待ちは、まだ渡していない指示と分けて次の指示を止めない。
ALTER TABLE worker_instructions ADD COLUMN receipt_pending INTEGER NOT NULL DEFAULT 0 CHECK (receipt_pending IN (0,1));
