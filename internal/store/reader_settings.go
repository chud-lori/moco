package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// ReaderSettings is the reader's display preferences as the client stores them.
type ReaderSettings struct {
	Settings        json.RawMessage `json:"settings"`
	ClientUpdatedAt int64           `json:"updatedAt"`
}

func (s *Store) GetReaderSettings(ctx context.Context, userID string) (ReaderSettings, error) {
	var settings string
	var rs ReaderSettings
	err := s.db.QueryRowContext(ctx, `
		SELECT settings, client_updated_at
		FROM reader_settings
		WHERE user_id = ?`,
		userID,
	).Scan(&settings, &rs.ClientUpdatedAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ReaderSettings{}, ErrNotFound
		}
		return ReaderSettings{}, err
	}
	rs.Settings = json.RawMessage(settings)
	return rs, nil
}

// PutReaderSettings keeps whichever copy has the later ClientUpdatedAt and returns the stored one.
func (s *Store) PutReaderSettings(ctx context.Context, userID string, rs ReaderSettings) (ReaderSettings, error) {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO reader_settings (user_id, settings, client_updated_at)
		VALUES (?, ?, ?)
		ON CONFLICT(user_id) DO UPDATE SET
			settings = excluded.settings,
			client_updated_at = excluded.client_updated_at
		WHERE excluded.client_updated_at > reader_settings.client_updated_at`,
		userID, string(rs.Settings), rs.ClientUpdatedAt,
	)
	if err != nil {
		return ReaderSettings{}, err
	}
	return s.GetReaderSettings(ctx, userID)
}
