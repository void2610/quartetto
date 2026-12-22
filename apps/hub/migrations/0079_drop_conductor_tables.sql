-- 読み書きするコードの無い表を消す。参照する側から順に落とす
DROP TABLE IF EXISTS memories_fts;
DROP TABLE IF EXISTS memories;
DROP TABLE IF EXISTS memory_reviews;
DROP TABLE IF EXISTS utterances;
DROP TABLE IF EXISTS journal;
DROP TABLE IF EXISTS agenda;
DROP TABLE IF EXISTS task_symptoms;
DROP TABLE IF EXISTS organizer_tokens;
DROP TABLE IF EXISTS organizer_settings;
DROP TABLE IF EXISTS console_attachments;
DROP TABLE IF EXISTS console_replies;
DROP TABLE IF EXISTS console_messages;
DROP TABLE IF EXISTS duet_start_inbox;
DROP TABLE IF EXISTS retired_lease_agents;
