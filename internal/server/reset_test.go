package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"moco/internal/store"
)

func TestPasswordResetLinkWorksOnceAndEndsSessions(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "reset@example.com")
	other := newJarClient(t)
	seedCSRFCookie(t, other, baseURL)
	doJSON(t, other, http.MethodPost, baseURL+"/api/v1/auth/login", map[string]string{
		"email": "reset@example.com", "password": "verysecurepass",
	}, http.StatusOK).Body.Close()

	token, err := srv.store.CreatePasswordReset(context.Background(), userID, time.Now().UTC())
	if err != nil {
		t.Fatalf("create reset: %v", err)
	}
	pageURL := baseURL + "/reset-password?token=" + url.QueryEscape(token)
	if status, body := getBody(t, newJarClient(t), pageURL); status != http.StatusOK || !strings.Contains(body, "data-reset-password-form") {
		t.Fatalf("reset page status = %d, has form = %v", status, strings.Contains(body, "data-reset-password-form"))
	}

	visitor := newJarClient(t)
	seedCSRFCookie(t, visitor, baseURL)
	reset := map[string]string{"token": token, "newPassword": "brand-new-password"}
	doJSON(t, visitor, http.MethodPost, baseURL+"/api/v1/auth/password/reset", reset, http.StatusOK).Body.Close()

	for _, c := range []*http.Client{client, other} {
		doJSON(t, c, http.MethodGet, baseURL+"/api/v1/auth/me", nil, http.StatusUnauthorized).Body.Close()
	}
	doJSON(t, visitor, http.MethodPost, baseURL+"/api/v1/auth/password/reset", map[string]string{
		"token": token, "newPassword": "a-third-password",
	}, http.StatusBadRequest).Body.Close()
	if status, body := getBody(t, newJarClient(t), pageURL); status != http.StatusOK || strings.Contains(body, "data-reset-password-form") {
		t.Fatalf("used link still offers the form (status %d)", status)
	}

	doJSON(t, visitor, http.MethodPost, baseURL+"/api/v1/auth/login", map[string]string{
		"email": "reset@example.com", "password": "verysecurepass",
	}, http.StatusUnauthorized).Body.Close()
	doJSON(t, visitor, http.MethodPost, baseURL+"/api/v1/auth/login", map[string]string{
		"email": "reset@example.com", "password": "brand-new-password",
	}, http.StatusOK).Body.Close()
}

func TestPasswordResetLinkExpiresAfterThirtyMinutes(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "reset-expired@example.com")
	ctx := context.Background()
	issued := time.Now().UTC().Add(-store.PasswordResetTTL - time.Second)
	token, err := srv.store.CreatePasswordReset(ctx, userID, issued)
	if err != nil {
		t.Fatalf("create reset: %v", err)
	}
	if _, err := srv.store.CheckPasswordReset(ctx, token, issued.Add(store.PasswordResetTTL-time.Second)); err != nil {
		t.Fatalf("token rejected inside its 30 minutes: %v", err)
	}
	doJSON(t, client, http.MethodPost, baseURL+"/api/v1/auth/password/reset", map[string]string{
		"token": token, "newPassword": "brand-new-password",
	}, http.StatusBadRequest).Body.Close()
	doJSON(t, client, http.MethodGet, baseURL+"/api/v1/auth/me", nil, http.StatusOK).Body.Close()
}

func TestPasswordResetRefusesTamperedAndReplacedTokens(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "reset-tamper@example.com")
	ctx := context.Background()
	older, err := srv.store.CreatePasswordReset(ctx, userID, time.Now().UTC())
	if err != nil {
		t.Fatalf("create reset: %v", err)
	}
	token, err := srv.store.CreatePasswordReset(ctx, userID, time.Now().UTC())
	if err != nil {
		t.Fatalf("create reset: %v", err)
	}
	id, secret, _ := strings.Cut(token, ".")
	flipped := []byte(secret)
	flipped[0] ^= 1
	for _, bad := range []string{older, id + "." + string(flipped), id, "", "." + secret} {
		doJSON(t, client, http.MethodPost, baseURL+"/api/v1/auth/password/reset", map[string]string{
			"token": bad, "newPassword": "brand-new-password",
		}, http.StatusBadRequest).Body.Close()
	}
	doJSON(t, client, http.MethodGet, baseURL+"/api/v1/auth/me", nil, http.StatusOK).Body.Close()
}

func TestPasswordResetTokenIsStoredHashed(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "reset-hashed@example.com")
	token, err := srv.store.CreatePasswordReset(context.Background(), userID, time.Now().UTC())
	if err != nil {
		t.Fatalf("create reset: %v", err)
	}
	_, secret, _ := strings.Cut(token, ".")
	db, err := sql.Open("sqlite", filepath.Join(srv.cfg.DataDir, "moco.sqlite"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	var stored string
	if err := db.QueryRow(`SELECT token_hash FROM password_resets WHERE user_id = ?`, userID).Scan(&stored); err != nil {
		t.Fatalf("read reset row: %v", err)
	}
	if stored == "" || strings.Contains(stored, secret) || strings.Contains(token, stored) {
		t.Fatalf("reset token stored in the clear: %q", stored)
	}
}

func TestAccountDeleteRemovesResetLinks(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "reset-deleted@example.com")
	if _, err := srv.store.CreatePasswordReset(context.Background(), userID, time.Now().UTC()); err != nil {
		t.Fatalf("create reset: %v", err)
	}
	doJSON(t, client, http.MethodDelete, baseURL+"/api/v1/auth/me", map[string]string{"password": "verysecurepass"}, http.StatusOK).Body.Close()
	db, err := sql.Open("sqlite", filepath.Join(srv.cfg.DataDir, "moco.sqlite"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM password_resets WHERE user_id = ?`, userID).Scan(&n); err != nil || n != 0 {
		t.Fatalf("reset rows left after delete = %d (%v)", n, err)
	}
}

func TestLoginRacingAResetGetsNoSession(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	const email = "reset-race@example.com"
	userID := signupUser(t, client, baseURL, email)
	ctx := context.Background()
	_, checkedHash, err := srv.store.GetUserByEmail(ctx, email)
	if err != nil {
		t.Fatalf("load hash: %v", err)
	}
	token, err := srv.store.CreatePasswordReset(ctx, userID, time.Now().UTC())
	if err != nil {
		t.Fatalf("create reset: %v", err)
	}
	if _, err := srv.store.ResetPasswordWithToken(ctx, token, "$argon2id$after-reset", time.Now().UTC()); err != nil {
		t.Fatalf("reset: %v", err)
	}
	now := time.Now().UTC()
	err = srv.store.CreateSessionIfPasswordHash(ctx, "sess_race", userID, "raced-token", checkedHash, now.Add(time.Hour), now)
	if !errors.Is(err, store.ErrCredentialChanged) {
		t.Fatalf("session insert with the pre-reset hash: err = %v, want ErrCredentialChanged", err)
	}
	if _, err := srv.store.GetSession(ctx, "raced-token"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("raced session exists: %v", err)
	}
}
