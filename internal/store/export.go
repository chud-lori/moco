package store

import (
	"context"
	"time"
)

// ListProgress returns every reading position the user has saved, newest first.
func (s *Store) ListProgress(ctx context.Context, userID string) ([]ReadingProgress, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT user_id, book_id, locator, progress_percent, updated_at
		FROM reading_progress
		WHERE user_id = ?
		ORDER BY updated_at DESC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []ReadingProgress
	for rows.Next() {
		var item ReadingProgress
		var updatedAt string
		if err := rows.Scan(&item.UserID, &item.BookID, &item.Locator, &item.ProgressPercent, &updatedAt); err != nil {
			return nil, err
		}
		item.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAt)
		items = append(items, item)
	}
	return items, rows.Err()
}
