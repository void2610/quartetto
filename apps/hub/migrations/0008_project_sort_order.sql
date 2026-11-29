-- FIX-66: プロジェクトの並び順 (既定は id の順に 10, 20, 30…)
ALTER TABLE projects ADD COLUMN sort_order INTEGER;
UPDATE projects
SET sort_order = (SELECT COUNT(*) FROM projects p2 WHERE p2.id <= projects.id) * 10;
