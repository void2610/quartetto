-- 起動依頼を登録した依頼用の鍵を控え、照会と再送をその鍵に限る。管理用と Conductor の依頼は NULL。
ALTER TABLE worker_starts ADD COLUMN requester TEXT;
