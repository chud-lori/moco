-- Client Idempotency-Key of the upload that created the book; NULL for older rows.
ALTER TABLE books ADD COLUMN upload_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_books_user_upload_key ON books(user_id, upload_key);
