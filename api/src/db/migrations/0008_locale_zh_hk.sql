-- users.locale also accepts 'zh-HK'. SQLite cannot alter a CHECK in place and rebuilding `users` would cascade through every table
-- that references it, so the column is swapped instead: add the widened one, copy, drop the old one (its own CHECK goes with it),
-- rename. Nothing else refers to the column (no index, no table-level CHECK).
ALTER TABLE users ADD COLUMN locale_new TEXT NOT NULL DEFAULT 'zh-TW' CHECK (locale_new IN ('zh-TW', 'zh-HK', 'en'));
UPDATE users SET locale_new = locale;
ALTER TABLE users DROP COLUMN locale;
ALTER TABLE users RENAME COLUMN locale_new TO locale;
