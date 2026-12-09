-- Console の左の一覧から隠したプロジェクト (NULL は出す)。隠しても sort_order は保ち、戻すと元の位置に出る
ALTER TABLE projects ADD COLUMN hidden_at TEXT;
