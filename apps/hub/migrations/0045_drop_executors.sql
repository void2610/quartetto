-- 案A の段6: 実行先 (executors) の互換を外す。
-- lease はエージェント・台・提供先を持つので、影の行と leases.executor_id は要らない
DROP INDEX IF EXISTS leases_active;
DROP INDEX IF EXISTS leases_executor;
ALTER TABLE leases DROP COLUMN executor_id;
DROP TABLE executors;
