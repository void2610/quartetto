-- Worker の「いまの作業の1行」と「最後の動きの時刻」 (mod の見回りが変わったときだけ PATCH で送る)
ALTER TABLE leases ADD COLUMN activity_text TEXT;
ALTER TABLE leases ADD COLUMN last_activity_at TEXT;
