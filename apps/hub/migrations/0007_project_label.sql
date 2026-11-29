-- FIX-58: プロジェクトの目印の絵文字と表示名
ALTER TABLE projects ADD COLUMN emoji TEXT;
ALTER TABLE projects ADD COLUMN display_name TEXT;
