-- 1 = account deletion accepted but its stored files are not all removed yet.
ALTER TABLE users ADD COLUMN delete_pending INTEGER NOT NULL DEFAULT 0;
