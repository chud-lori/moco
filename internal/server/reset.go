package server

import (
	"errors"
	"net/http"
	"time"

	"moco/internal/auth"
	"moco/internal/store"
)

type resetPageData struct {
	pageData
	Valid bool
}

func (s *Server) handleResetPasswordPage(w http.ResponseWriter, r *http.Request) {
	// The token sits in the URL, so keep it out of Referer headers and caches.
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "no-store")
	_, err := s.store.CheckPasswordReset(r.Context(), r.URL.Query().Get("token"), time.Now().UTC())
	if err != nil && !errors.Is(err, store.ErrResetTokenInvalid) {
		http.Error(w, "failed to check reset link", http.StatusInternalServerError)
		return
	}
	s.renderTemplate(w, "reset.html", resetPageData{
		pageData: pageData{Title: "Set a new password - Moco"},
		Valid:    err == nil,
	})
}

func (s *Server) handleResetPassword(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token       string `json:"token"`
		NewPassword string `json:"newPassword"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if err := auth.PasswordLooksValid(req.NewPassword); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	// Checked before hashing so a bogus token never costs an Argon2 run.
	if _, err := s.store.CheckPasswordReset(r.Context(), req.Token, time.Now().UTC()); err != nil {
		writeResetTokenError(w, err)
		return
	}
	newHash, err := auth.HashPassword(r.Context(), req.NewPassword)
	if err != nil {
		writePasswordHashError(w, err)
		return
	}
	if _, err := s.store.ResetPasswordWithToken(r.Context(), req.Token, newHash, time.Now().UTC()); err != nil {
		writeResetTokenError(w, err)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     s.cfg.CookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		MaxAge:   -1,
		SameSite: http.SameSiteLaxMode,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func writeResetTokenError(w http.ResponseWriter, err error) {
	if errors.Is(err, store.ErrResetTokenInvalid) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "this reset link is invalid, used or expired; ask for a new one"})
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to reset password"})
}
