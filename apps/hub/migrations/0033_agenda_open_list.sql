-- 控えの画面 (Agenda.dc.html) の開いている控えを、区切り (期限が過ぎた・期限つき・
-- 期限なし) ごとに並び替えなしで頭から読む。既存の agenda_status (status, due_at) では
-- 期限なしの区切りが created_at の新しい順にならず、開いている期限なしをすべて読んで
-- 並べ替えることになる
CREATE INDEX IF NOT EXISTS agenda_open_list ON agenda(status, due_at, created_at, kind, id);
