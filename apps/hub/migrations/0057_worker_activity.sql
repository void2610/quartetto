-- Mod と Runner のどちらが更新しても、内容が変わったときだけ経過に残す。
CREATE TRIGGER leases_worker_activity AFTER UPDATE OF activity_text ON leases
WHEN new.activity_text IS NOT NULL AND new.activity_text IS NOT old.activity_text AND new.status='active' BEGIN
  INSERT INTO events(task_id,lease_id,type,payload,created_at)
    VALUES (new.task_id,new.id,'worker.activity',json_object('agent_id',new.agent_id,'text',new.activity_text),new.updated_at);
END;
