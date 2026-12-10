-- 人間の言った症状 (原文のまま)。受け取りで 1 件ずつ見るため、タスクの notes の文と分けて持つ
CREATE TABLE task_symptoms (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  message_id TEXT,
  source TEXT,
  words TEXT NOT NULL,
  scene TEXT,
  said_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  dropped_at TEXT,
  drop_reason TEXT
);
CREATE INDEX task_symptoms_task ON task_symptoms(task_id, said_at);
CREATE UNIQUE INDEX task_symptoms_task_message ON task_symptoms(task_id, message_id) WHERE message_id IS NOT NULL;
