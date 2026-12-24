CREATE TABLE IF NOT EXISTS reader_settings (
  user_id TEXT PRIMARY KEY,
  settings TEXT NOT NULL,
  -- Unix milliseconds from the client that made the change.
  client_updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Unix milliseconds when the reader reached the position; the later one wins.
ALTER TABLE reading_progress ADD COLUMN client_updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE reading_progress
SET client_updated_at = CAST(ROUND((julianday(updated_at) - 2440587.5) * 86400000) AS INTEGER);
