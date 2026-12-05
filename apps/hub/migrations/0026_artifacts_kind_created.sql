-- 最新の dreaming の提案を1行だけ読む (整理役の見回りが2分ごとに引く)
CREATE INDEX IF NOT EXISTS artifacts_kind_created ON artifacts(kind, created_at);
