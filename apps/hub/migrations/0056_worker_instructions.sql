ALTER TABLE leases ADD COLUMN instruction_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leases ADD COLUMN instruction_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leases ADD COLUMN instruction_closed INTEGER NOT NULL DEFAULT 0;

CREATE TABLE worker_instructions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  lease_id TEXT NOT NULL REFERENCES leases(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  text TEXT NOT NULL,
  timing TEXT NOT NULL CHECK (timing IN ('midway','after_turn')),
  state TEXT NOT NULL CHECK (state IN ('queued','sending','delivered','failed','unknown')),
  delivery_id TEXT UNIQUE,
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX worker_instructions_lease ON worker_instructions(lease_id,seq);
CREATE INDEX worker_instructions_task ON worker_instructions(task_id,seq);
CREATE INDEX worker_instructions_pending ON worker_instructions(lease_id,seq) WHERE state IN ('queued','sending');

-- 見回りでは本文を読まず、未送信の有無と観測中の変更だけを判定する。
CREATE TRIGGER worker_instructions_ai AFTER INSERT ON worker_instructions BEGIN
  UPDATE leases SET instruction_revision=instruction_revision+1, instruction_pending=instruction_pending+1 WHERE id=new.lease_id;
END;
CREATE TRIGGER worker_instructions_au AFTER UPDATE OF state ON worker_instructions WHEN old.state<>new.state BEGIN
  UPDATE leases SET instruction_revision=instruction_revision+1,
    instruction_pending=instruction_pending-(old.state IN ('queued','sending'))+(new.state IN ('queued','sending')) WHERE id=new.lease_id;
END;

-- 旧クライアントの返却や取り消しでも、別の作業に待機中の指示を持ち越さない。
CREATE TRIGGER worker_instructions_release AFTER UPDATE OF status,task_id ON leases
WHEN old.instruction_pending>0 AND (new.status='released' OR new.task_id IS NOT old.task_id) BEGIN
  UPDATE worker_instructions SET state=CASE state WHEN 'queued' THEN 'failed' ELSE 'unknown' END,
    detail='作業が終了しました', updated_at=new.updated_at WHERE lease_id=old.id AND state IN ('queued','sending');
END;
CREATE TRIGGER worker_instructions_cancel AFTER UPDATE OF status ON tasks
WHEN new.status IN ('cancelled','done') AND new.status<>old.status BEGIN
  UPDATE worker_instructions SET state=CASE state WHEN 'queued' THEN 'failed' ELSE 'unknown' END,
    detail='タスクが終了しました', updated_at=new.updated_at WHERE task_id=old.id AND state IN ('queued','sending');
END;
