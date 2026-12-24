package store

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"errors"
	"strings"
	"time"
)

// PasswordResetTTL is how long a reset link stays usable after it is created.
const PasswordResetTTL = 30 * time.Minute

// ErrResetTokenInvalid covers an unknown, tampered, expired or already used reset token.
var ErrResetTokenInvalid = errors.New("reset token is invalid or expired")

// CreatePasswordReset replaces any outstanding link for the user and returns the raw "<id>.<secret>" token.
func (s *Store) CreatePasswordReset(ctx context.Context, userID string, now time.Time) (string, error) {
	id, err := randomURLToken(12)
	if err != nil {
		return "", err
	}
	secret, err := randomURLToken(32)
	if err != nil {
		return "", err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `DELETE FROM password_resets WHERE user_id = ?`, userID); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?)`,
		"pwr_"+id, userID, hashToken(secret),
		now.Add(PasswordResetTTL).UTC().Format(time.RFC3339Nano), now.UTC().Format(time.RFC3339Nano),
	); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return "pwr_" + id + "." + secret, nil
}

// CheckPasswordReset returns the account a still-valid token belongs to, without using it.
func (s *Store) CheckPasswordReset(ctx context.Context, rawToken string, now time.Time) (string, error) {
	userID, _, err := lookupPasswordReset(ctx, s.db, rawToken, now)
	return userID, err
}

// ResetPasswordWithToken spends the token, sets the new hash and ends every session of the account.
func (s *Store) ResetPasswordWithToken(ctx context.Context, rawToken, newHash string, now time.Time) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	userID, id, err := lookupPasswordReset(ctx, tx, rawToken, now)
	if err != nil {
		return "", err
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM password_resets WHERE id = ?`, id)
	if err != nil {
		return "", err
	}
	if rows, _ := res.RowsAffected(); rows == 0 {
		return "", ErrResetTokenInvalid
	}
	res, err = tx.ExecContext(ctx,
		`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND delete_pending = 0`,
		newHash, now.UTC().Format(time.RFC3339Nano), userID)
	if err != nil {
		return "", err
	}
	if rows, _ := res.RowsAffected(); rows == 0 {
		return "", ErrResetTokenInvalid
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE user_id = ?`, userID); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM password_resets WHERE user_id = ?`, userID); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return userID, nil
}

func lookupPasswordReset(ctx context.Context, q interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}, rawToken string, now time.Time) (userID, id string, err error) {
	id, secret, ok := strings.Cut(rawToken, ".")
	if !ok || id == "" || secret == "" {
		return "", "", ErrResetTokenInvalid
	}
	var storedHash, expiresAt string
	err = q.QueryRowContext(ctx, `
		SELECT r.user_id, r.token_hash, r.expires_at
		FROM password_resets r
		JOIN users u ON u.id = r.user_id AND u.delete_pending = 0
		WHERE r.id = ?`, id,
	).Scan(&userID, &storedHash, &expiresAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", "", ErrResetTokenInvalid
		}
		return "", "", err
	}
	if subtle.ConstantTimeCompare([]byte(hashToken(secret)), []byte(storedHash)) != 1 {
		return "", "", ErrResetTokenInvalid
	}
	expires, err := time.Parse(time.RFC3339Nano, expiresAt)
	if err != nil || !now.Before(expires) {
		return "", "", ErrResetTokenInvalid
	}
	return userID, id, nil
}

func randomURLToken(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}
