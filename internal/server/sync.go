package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"moco/internal/store"
)

const maxReaderSettingsBytes = 4 << 10

// clampClientTime defaults a missing client time to now and caps one from a
// clock running ahead, so a skewed device cannot outrank every later save.
func clampClientTime(clientMillis *int64, now time.Time) int64 {
	if clientMillis == nil || *clientMillis > now.UnixMilli() {
		return now.UnixMilli()
	}
	return max(*clientMillis, 0)
}

func (s *Server) handleGetReaderSettings(w http.ResponseWriter, r *http.Request) {
	user, err := s.requireUser(r)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "authentication required"})
		return
	}
	rs, err := s.store.GetReaderSettings(r.Context(), user.ID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeJSON(w, http.StatusOK, map[string]any{"settings": nil, "updatedAt": 0})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to load reader settings"})
		return
	}
	writeJSON(w, http.StatusOK, rs)
}

func (s *Server) handlePutReaderSettings(w http.ResponseWriter, r *http.Request) {
	user, err := s.requireUser(r)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "authentication required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxReaderSettingsBytes)
	var req struct {
		Settings  json.RawMessage `json:"settings"`
		UpdatedAt *int64          `json:"updatedAt"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if !bytes.HasPrefix(bytes.TrimSpace(req.Settings), []byte("{")) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "settings must be an object"})
		return
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, req.Settings); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json payload"})
		return
	}
	stored, err := s.store.PutReaderSettings(r.Context(), user.ID, store.ReaderSettings{
		Settings:        compact.Bytes(),
		ClientUpdatedAt: clampClientTime(req.UpdatedAt, time.Now().UTC()),
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to save reader settings"})
		return
	}
	writeJSON(w, http.StatusOK, stored)
}
