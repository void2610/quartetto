-- 実行先の優先の順 (既定は id の順に 10, 20, 30…。NULL は末尾)
ALTER TABLE executors ADD COLUMN sort_order INTEGER;
UPDATE executors
SET sort_order = (SELECT COUNT(*) FROM executors e2 WHERE e2.id <= executors.id) * 10;
