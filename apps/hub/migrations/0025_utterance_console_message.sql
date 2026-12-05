-- Console の発言 (console_messages) から入れた発言を元の発言と結び、同じ発言が二度届いても1行にする
ALTER TABLE utterances ADD COLUMN console_message_id TEXT;
CREATE UNIQUE INDEX utterances_console_message ON utterances(console_message_id) WHERE console_message_id IS NOT NULL;
