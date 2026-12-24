package server

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

type progressResponse struct {
	Applied  bool `json:"applied"`
	Progress struct {
		Locator         string  `json:"locator"`
		ProgressPercent float64 `json:"progressPercent"`
		ClientUpdatedAt int64   `json:"clientUpdatedAt"`
	} `json:"progress"`
}

func signedInReaderWithBook(t *testing.T, email string) (*http.Client, string, string) {
	t.Helper()
	client, baseURL := newTestClient(t)
	seedCSRFCookie(t, client, baseURL)
	doJSON(t, client, http.MethodPost, baseURL+"/api/v1/auth/signup", map[string]string{
		"email":    email,
		"password": "verysecurepass",
	}, http.StatusCreated)
	bookID := uploadMultipart(t, client, baseURL, map[string]string{
		"title":      "Sync Book",
		"visibility": "private",
	}, "file", "sync.md", []byte("# One\n\nText.\n"))
	return client, baseURL, bookID
}

func putProgress(t *testing.T, client *http.Client, url string, payload map[string]any) progressResponse {
	t.Helper()
	var out progressResponse
	decodeBody(t, doJSON(t, client, http.MethodPut, url, payload, http.StatusOK), &out)
	return out
}

func TestPutProgressKeepsTheNewerPositionAndReturnsIt(t *testing.T) {
	t.Parallel()
	client, baseURL, bookID := signedInReaderWithBook(t, "sync@example.com")
	progressURL := baseURL + "/api/v1/books/" + bookID + "/progress"
	phoneTime := time.Now().Add(-time.Minute).UnixMilli()

	phone := putProgress(t, client, progressURL, map[string]any{
		"locator": "ch-12", "progressPercent": 64, "clientUpdatedAt": phoneTime,
	})
	if !phone.Applied || phone.Progress.Locator != "ch-12" {
		t.Fatalf("phone save = %+v, want applied", phone)
	}

	laptop := putProgress(t, client, progressURL, map[string]any{
		"locator": "ch-3", "progressPercent": 20, "clientUpdatedAt": phoneTime - 60_000,
	})
	if laptop.Applied {
		t.Fatal("older laptop save was applied")
	}
	if laptop.Progress.Locator != "ch-12" || laptop.Progress.ProgressPercent != 64 || laptop.Progress.ClientUpdatedAt != phoneTime {
		t.Fatalf("laptop response = %+v, want the stored 64%%", laptop.Progress)
	}

	var got progressResponse
	decodeBody(t, doJSON(t, client, http.MethodGet, progressURL, nil, http.StatusOK), &got)
	if got.Progress.Locator != "ch-12" {
		t.Fatalf("stored locator = %q, want ch-12", got.Progress.Locator)
	}
}

func TestPutProgressCapsClientTimeFromTheFuture(t *testing.T) {
	t.Parallel()
	client, baseURL, bookID := signedInReaderWithBook(t, "skew@example.com")
	progressURL := baseURL + "/api/v1/books/" + bookID + "/progress"

	skewed := putProgress(t, client, progressURL, map[string]any{
		"locator": "ch-1", "progressPercent": 5, "clientUpdatedAt": time.Now().Add(24 * time.Hour).UnixMilli(),
	})
	if skewed.Progress.ClientUpdatedAt > time.Now().UnixMilli() {
		t.Fatalf("future client time stored as %d", skewed.Progress.ClientUpdatedAt)
	}
	// The capped save is stamped with server now, so the next one needs a later millisecond to be newer.
	time.Sleep(2 * time.Millisecond)
	legacy := putProgress(t, client, progressURL, map[string]any{"locator": "ch-2", "progressPercent": 9})
	if !legacy.Applied || legacy.Progress.Locator != "ch-2" {
		t.Fatalf("save without clientUpdatedAt = %+v, want applied as now", legacy)
	}
}

func TestReaderSettingsFollowTheAccount(t *testing.T) {
	t.Parallel()
	client, baseURL, _ := signedInReaderWithBook(t, "settings@example.com")
	settingsURL := baseURL + "/api/v1/me/reader-settings"

	var empty struct {
		Settings map[string]any `json:"settings"`
	}
	decodeBody(t, doJSON(t, client, http.MethodGet, settingsURL, nil, http.StatusOK), &empty)
	if empty.Settings != nil {
		t.Fatalf("new account settings = %v, want null", empty.Settings)
	}

	doJSON(t, client, http.MethodPut, settingsURL, map[string]any{
		"settings": map[string]any{"theme": "night", "fontScale": 1.2}, "updatedAt": 2_000,
	}, http.StatusOK).Body.Close()
	doJSON(t, client, http.MethodPut, settingsURL, map[string]any{
		"settings": map[string]any{"theme": "paper"}, "updatedAt": 1_000,
	}, http.StatusOK).Body.Close()
	doJSON(t, client, http.MethodPut, settingsURL, map[string]any{
		"settings": []string{"not", "an", "object"}, "updatedAt": 3_000,
	}, http.StatusBadRequest).Body.Close()

	// A second login stands in for another device.
	other := newJarClient(t)
	seedCSRFCookie(t, other, baseURL)
	doJSON(t, other, http.MethodPost, baseURL+"/api/v1/auth/login", map[string]string{
		"email":    "settings@example.com",
		"password": "verysecurepass",
	}, http.StatusOK).Body.Close()
	var got struct {
		Settings  map[string]any `json:"settings"`
		UpdatedAt int64          `json:"updatedAt"`
	}
	decodeBody(t, doJSON(t, other, http.MethodGet, settingsURL, nil, http.StatusOK), &got)
	if got.Settings["theme"] != "night" || got.Settings["fontScale"] != 1.2 || got.UpdatedAt != 2_000 {
		t.Fatalf("settings on the second device = %+v", got)
	}

	anon := newJarClient(t)
	doJSON(t, anon, http.MethodGet, settingsURL, nil, http.StatusUnauthorized).Body.Close()
}

func TestServiceWorkerCachesBookFilesSeparately(t *testing.T) {
	t.Parallel()
	client, baseURL, bookID := signedInReaderWithBook(t, "offline@example.com")

	_, sw := getBody(t, client, baseURL+"/sw.js")
	for _, needle := range []string{"importScripts('/static/sw-books.js?v=" + AssetVersion + "')", "k !== BOOK_CACHE", "fetchBook(event)"} {
		if !strings.Contains(sw, needle) {
			t.Fatalf("sw.js is missing %q", needle)
		}
	}
	if status, books := getBody(t, client, baseURL+"/static/sw-books.js"); status != http.StatusOK || !strings.Contains(books, "const BOOK_CACHE = 'moco-books'") {
		t.Fatalf("sw-books.js status = %d, or it does not define the book cache", status)
	}
	if _, app := getBody(t, client, baseURL+"/static/app.js"); !strings.Contains(app, `caches.delete("moco-books")`) {
		t.Fatal("app.js does not clear the book cache on logout")
	}
	assertReaderContains(t, client, baseURL+"/books/"+bookID+"/read", `data-user-id="usr_`)
}

func TestPutProgressCorrectsClockSkewWithSentAt(t *testing.T) {
	t.Parallel()
	client, baseURL, bookID := signedInReaderWithBook(t, "clocks@example.com")
	progressURL := baseURL + "/api/v1/books/" + bookID + "/progress"
	now := time.Now()

	phone := putProgress(t, client, progressURL, map[string]any{
		"locator": "ch-12", "progressPercent": 64,
		"clientUpdatedAt": now.Add(-time.Minute).UnixMilli(), "sentAt": now.UnixMilli(),
	})
	if !phone.Applied {
		t.Fatal("phone save was not applied")
	}

	// The laptop runs 10 minutes slow and turns a page now: it is the newest position.
	slowNow := now.Add(-10 * time.Minute).UnixMilli()
	slow := putProgress(t, client, progressURL, map[string]any{
		"locator": "ch-13", "progressPercent": 66, "clientUpdatedAt": slowNow, "sentAt": slowNow,
	})
	if !slow.Applied || slow.Progress.Locator != "ch-13" {
		t.Fatalf("slow device page turn = %+v, want applied", slow)
	}
	if skew := time.Now().UnixMilli() - slow.Progress.ClientUpdatedAt; skew < 0 || skew > 5_000 {
		t.Fatalf("slow device stored time is %d ms from server now", skew)
	}

	// A tablet runs 1 hour fast and retries a save it queued 30 minutes ago.
	fastNow := time.Now().Add(time.Hour)
	fast := putProgress(t, client, progressURL, map[string]any{
		"locator": "ch-2", "progressPercent": 10,
		"clientUpdatedAt": fastNow.Add(-30 * time.Minute).UnixMilli(), "sentAt": fastNow.UnixMilli(),
	})
	if fast.Applied || fast.Progress.Locator != "ch-13" {
		t.Fatalf("fast device stale save = %+v, want the stored ch-13 kept", fast)
	}
}
