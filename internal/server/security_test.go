package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/textproto"
	"strings"
	"testing"
	"time"

	"moco/internal/store"
)

func signupUser(t *testing.T, client *http.Client, baseURL, email string) string {
	t.Helper()
	seedCSRFCookie(t, client, baseURL)
	resp := doJSON(t, client, http.MethodPost, baseURL+"/api/v1/auth/signup", map[string]string{
		"email":    email,
		"password": "verysecurepass",
	}, http.StatusCreated)
	var payload struct {
		User struct {
			ID string `json:"id"`
		} `json:"user"`
	}
	decodeBody(t, resp, &payload)
	return payload.User.ID
}

func newJarClient(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("cookie jar: %v", err)
	}
	return &http.Client{Jar: jar}
}

func postMultipartFile(t *testing.T, client *http.Client, baseURL, path, filename, partType string, contents []byte) *http.Response {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	_ = writer.WriteField("visibility", "public")
	header := textproto.MIMEHeader{}
	header.Set("Content-Disposition", `form-data; name="file"; filename="`+filename+`"`)
	header.Set("Content-Type", partType)
	part, err := writer.CreatePart(header)
	if err != nil {
		t.Fatalf("create part: %v", err)
	}
	_, _ = part.Write(contents)
	_ = writer.Close()
	req, _ := http.NewRequest(http.MethodPost, baseURL+path, &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("X-CSRF-Token", csrfToken(t, client, baseURL))
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("post %s: %v", path, err)
	}
	return resp
}

func TestServedBookMIMEIgnoresClientContentType(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "mime@example.com")

	resp := postMultipartFile(t, client, baseURL, "/api/v1/books/upload", "notes.md", "text/javascript", []byte("alert(1)\n"))
	var uploaded struct {
		Book struct {
			ID       string `json:"id"`
			MIMEType string `json:"mimeType"`
		} `json:"book"`
	}
	decodeBody(t, resp, &uploaded)
	if uploaded.Book.MIMEType != "text/markdown; charset=utf-8" {
		t.Fatalf("stored mime = %q", uploaded.Book.MIMEType)
	}

	// A row written before this fix may still carry a client-chosen MIME.
	ctx := context.Background()
	key := keyForBook(userID, "book_legacy", "original.md")
	if err := srv.storage.Put(ctx, key, strings.NewReader("<script>x</script>"), "text/html", 0); err != nil {
		t.Fatalf("put legacy object: %v", err)
	}
	now := time.Now().UTC()
	if err := srv.store.CreateBook(ctx, store.Book{
		ID: "book_legacy", UserID: userID, Title: "Legacy", Format: "md", Visibility: "public",
		StoragePath: key, OriginalFilename: "legacy.md", MIMEType: "text/html", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("create legacy book: %v", err)
	}

	anon := newJarClient(t)
	for _, id := range []string{uploaded.Book.ID, "book_legacy"} {
		for _, path := range []string{"/content", "/download"} {
			res, err := anon.Get(baseURL + "/api/v1/books/" + id + path)
			if err != nil {
				t.Fatalf("get %s%s: %v", id, path, err)
			}
			res.Body.Close()
			if res.StatusCode != http.StatusOK {
				t.Fatalf("%s%s status = %d", id, path, res.StatusCode)
			}
			if ct := res.Header.Get("Content-Type"); ct != "text/markdown; charset=utf-8" {
				t.Fatalf("%s%s content-type = %q", id, path, ct)
			}
			if csp := res.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") {
				t.Fatalf("%s%s csp = %q, want sandbox", id, path, csp)
			}
			if res.Header.Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("%s%s missing nosniff", id, path)
			}
		}
	}
}

func TestGoogleLinkClearsPasswordAndRevokesSessions(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	const email = "prelinked@example.com"
	userID := signupUser(t, client, baseURL, email)
	doJSON(t, client, http.MethodGet, baseURL+"/api/v1/auth/me", nil, http.StatusOK).Body.Close()

	req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/google/callback", nil)
	user, err := srv.findOrCreateGoogleUser(req, googleProfile{Sub: "sub-123", Email: email, EmailVerified: true})
	if err != nil {
		t.Fatalf("link google user: %v", err)
	}
	if user.ID != userID {
		t.Fatalf("linked user = %q, want %q", user.ID, userID)
	}

	hasPassword, err := srv.store.HasPassword(context.Background(), userID)
	if err != nil || hasPassword {
		t.Fatalf("HasPassword = %v, %v; want false", hasPassword, err)
	}
	doJSON(t, client, http.MethodGet, baseURL+"/api/v1/auth/me", nil, http.StatusUnauthorized).Body.Close()
	doJSON(t, newLoggedOutClient(t, baseURL), http.MethodPost, baseURL+"/api/v1/auth/login", map[string]string{
		"email":    email,
		"password": "verysecurepass",
	}, http.StatusUnauthorized).Body.Close()
}

func newLoggedOutClient(t *testing.T, baseURL string) *http.Client {
	t.Helper()
	c := newJarClient(t)
	seedCSRFCookie(t, c, baseURL)
	return c
}

func TestInspectRejectsOversizedEPUBEntry(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	signupUser(t, client, baseURL, "zip@example.com")

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	f, _ := zw.Create("content.opf")
	_, _ = f.Write(bytes.Repeat([]byte(" "), 8<<20))
	_ = zw.Close()

	for _, path := range []string{"/api/v1/books/inspect", "/api/v1/books/upload"} {
		resp := postMultipartFile(t, client, baseURL, path, "bomb.epub", "application/epub+zip", buf.Bytes())
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("%s status = %d, want %d", path, resp.StatusCode, http.StatusUnprocessableEntity)
		}
	}
}

func TestPublicListingOmitsOwnerEmail(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	signupUser(t, client, baseURL, "owner.secret@example.com")
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Shown", "visibility": "public"}, "file", "shown.md", []byte("# Hi\n"))

	resp, err := newJarClient(t).Get(baseURL + "/api/v1/books/public")
	if err != nil {
		t.Fatalf("get public books: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	var payload struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || len(payload.Items) != 1 {
		t.Fatalf("unexpected public payload: %s", body)
	}
	if strings.Contains(string(body), "@example.com") || strings.Contains(string(body), "ownerEmail") {
		t.Fatalf("public listing leaks owner email: %s", body)
	}
}

func TestAuthRoutesAreRateLimited(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	seedCSRFCookie(t, client, baseURL)
	login := map[string]string{"email": "nobody@example.com", "password": "wrong-password"}
	for i := 0; i < authBurst; i++ {
		doJSON(t, client, http.MethodPost, baseURL+"/api/v1/auth/login", login, http.StatusUnauthorized).Body.Close()
	}
	doJSON(t, client, http.MethodPost, baseURL+"/api/v1/auth/login", login, http.StatusTooManyRequests).Body.Close()
	doJSON(t, client, http.MethodPost, baseURL+"/api/v1/auth/signup", map[string]string{
		"email": "late@example.com", "password": "verysecurepass",
	}, http.StatusTooManyRequests).Body.Close()
}

func TestIPRateLimiterRefills(t *testing.T) {
	t.Parallel()

	now := time.Unix(0, 0)
	l := newIPRateLimiter(2, time.Second)
	l.now = func() time.Time { return now }
	if !l.allow("a") || !l.allow("a") {
		t.Fatal("burst should be allowed")
	}
	if l.allow("a") {
		t.Fatal("third request should be limited")
	}
	if !l.allow("b") {
		t.Fatal("other IPs keep their own bucket")
	}
	now = now.Add(time.Second)
	if !l.allow("a") {
		t.Fatal("bucket should refill over time")
	}
}

func TestClientIPTrustsRealIPOnlyFromLocalProxy(t *testing.T) {
	t.Parallel()

	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("X-Real-IP", "203.0.113.7")
	r.RemoteAddr = "127.0.0.1:5000"
	if got := clientIP(r); got != "203.0.113.7" {
		t.Fatalf("via local proxy = %q", got)
	}
	r.RemoteAddr = "198.51.100.9:5000"
	if got := clientIP(r); got != "198.51.100.9" {
		t.Fatalf("direct public peer = %q", got)
	}
}

func TestWishlistHidesBooksThatWentPrivate(t *testing.T) {
	t.Parallel()

	owner, baseURL := newTestClient(t)
	signupUser(t, owner, baseURL, "author@example.com")
	bookID := uploadMultipart(t, owner, baseURL, map[string]string{"title": "Soon private", "visibility": "public"}, "file", "p.md", []byte("# P\n"))

	reader := newJarClient(t)
	signupUser(t, reader, baseURL, "fan@example.com")
	doJSON(t, reader, http.MethodPost, baseURL+"/api/v1/wishlist/"+bookID, nil, http.StatusOK).Body.Close()

	countWishlist := func() int {
		var payload struct {
			Items []struct {
				ID string `json:"id"`
			} `json:"items"`
		}
		decodeBody(t, doJSON(t, reader, http.MethodGet, baseURL+"/api/v1/wishlist", nil, http.StatusOK), &payload)
		return len(payload.Items)
	}
	if n := countWishlist(); n != 1 {
		t.Fatalf("wishlist before = %d, want 1", n)
	}
	doJSON(t, owner, http.MethodPut, baseURL+"/api/v1/books/"+bookID+"/visibility", map[string]string{"visibility": "private"}, http.StatusOK).Body.Close()
	if n := countWishlist(); n != 0 {
		t.Fatalf("wishlist after going private = %d, want 0", n)
	}
}
