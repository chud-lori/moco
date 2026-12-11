package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/textproto"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"moco/internal/auth"
	"moco/internal/storage"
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

func TestClientIPPrefersEdgeHeaderFromLocalProxy(t *testing.T) {
	t.Parallel()

	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("X-Real-IP", "172.70.1.1")
	r.Header.Set("CF-Connecting-IP", "203.0.113.7")
	r.RemoteAddr = "172.18.0.1:5000"
	if got := clientIP(r); got != "203.0.113.7" {
		t.Fatalf("via local proxy = %q, want the edge-reported client", got)
	}
	r.RemoteAddr = "198.51.100.9:5000"
	if got := clientIP(r); got != "198.51.100.9" {
		t.Fatalf("direct public peer = %q, header must be ignored", got)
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

func TestDeleteAccountIsRateLimited(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	signupUser(t, client, baseURL, "delete-limit@example.com")
	wrong := map[string]string{"password": "wrong-password"}
	for i := 1; i < authBurst; i++ {
		doJSON(t, client, http.MethodDelete, baseURL+"/api/v1/auth/me", wrong, http.StatusUnauthorized).Body.Close()
	}
	doJSON(t, client, http.MethodDelete, baseURL+"/api/v1/auth/me", wrong, http.StatusTooManyRequests).Body.Close()
}

func TestPasswordHashBusyMapsTo503(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	writePasswordHashError(rec, auth.ErrBusy)
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("busy status = %d, Retry-After = %q", rec.Code, rec.Header().Get("Retry-After"))
	}
}

func TestPasswordWritesRefuseAHashReplacedByGoogleLink(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	const email = "raced@example.com"
	userID := signupUser(t, client, baseURL, email)
	ctx := context.Background()
	_, verifiedHash, err := srv.store.GetUserByEmail(ctx, email)
	if err != nil {
		t.Fatalf("load hash: %v", err)
	}

	if err := srv.store.LinkGoogleSubResettingPassword(ctx, userID, "sub-race"); err != nil {
		t.Fatalf("link: %v", err)
	}

	expires := time.Now().Add(time.Hour)
	if err := srv.store.CreateSessionIfPasswordHash(ctx, "sess-race", userID, "raw-token", verifiedHash, expires, time.Now()); !errors.Is(err, store.ErrCredentialChanged) {
		t.Fatalf("session after link: err = %v, want ErrCredentialChanged", err)
	}
	if _, err := srv.store.GetSession(ctx, "raw-token"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("session row was written: %v", err)
	}
	if err := srv.store.UpdatePasswordIfHash(ctx, userID, verifiedHash, "$argon2id$attacker"); !errors.Is(err, store.ErrCredentialChanged) {
		t.Fatalf("password update after link: err = %v, want ErrCredentialChanged", err)
	}
	if has, err := srv.store.HasPassword(ctx, userID); err != nil || has {
		t.Fatalf("HasPassword = %v, %v; the link's reset must stand", has, err)
	}
}

func TestPasswordWritesSucceedWhileHashUnchanged(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	const email = "steady@example.com"
	signupUser(t, client, baseURL, email)
	doJSON(t, client, http.MethodPut, baseURL+"/api/v1/auth/password", map[string]string{
		"currentPassword": "verysecurepass", "newPassword": "anothersecurepass",
	}, http.StatusOK).Body.Close()
	doJSON(t, newLoggedOutClient(t, baseURL), http.MethodPost, baseURL+"/api/v1/auth/login", map[string]string{
		"email": email, "password": "anothersecurepass",
	}, http.StatusOK).Body.Close()
}

func setAnonymousOwner(t *testing.T, client *http.Client, baseURL string) {
	t.Helper()
	doJSON(t, client, http.MethodPut, baseURL+"/api/v1/auth/me", map[string]any{"anonymousOwner": true}, http.StatusOK).Body.Close()
}

func TestPublicBooksJSONHidesAnonymousOwner(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	userID := signupUser(t, client, baseURL, "hidden.owner@example.com")
	setAnonymousOwner(t, client, baseURL)
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Nameless", "visibility": "public"}, "file", "n.md", []byte("# N\n"))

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
	if strings.Contains(string(body), userID) || strings.Contains(string(body), "hidden.owner") {
		t.Fatalf("public listing leaks an anonymous owner: %s", body)
	}
}

func TestGeneratedCoverHidesAnonymousOwner(t *testing.T) {
	t.Parallel()

	book := store.Book{ID: "b1", Title: "T", OwnerDisplayName: "Visible Name", OwnerEmail: "secret.local@example.com", AnonymousOwner: true}
	svg := generateCoverSVG(book)
	if strings.Contains(svg, "Visible Name") || strings.Contains(svg, "secret.local") {
		t.Fatalf("anonymous cover names the owner: %s", svg)
	}
	book.AnonymousOwner = false
	if !strings.Contains(generateCoverSVG(book), "Visible Name") {
		t.Fatal("non-anonymous cover should still fall back to the owner name")
	}
}

func TestSetInitialPasswordRefusesWhenAPasswordLandedFirst(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	const email = "initial-race@example.com"
	userID := signupUser(t, client, baseURL, email)
	ctx := context.Background()
	if err := srv.store.LinkGoogleSubResettingPassword(ctx, userID, "sub-initial"); err != nil {
		t.Fatalf("link: %v", err)
	}

	if err := srv.store.SetPasswordIfEmpty(ctx, userID, "$argon2id$first"); err != nil {
		t.Fatalf("first set: %v", err)
	}
	if err := srv.store.SetPasswordIfEmpty(ctx, userID, "$argon2id$second"); !errors.Is(err, store.ErrCredentialChanged) {
		t.Fatalf("second set: err = %v, want ErrCredentialChanged", err)
	}
	if _, hash, err := srv.store.GetUserByEmail(ctx, email); err != nil || hash != "$argon2id$first" {
		t.Fatalf("hash = %q, %v; the first write must stand", hash, err)
	}
}

func TestDeleteAccountRefusesAfterCredentialChange(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	const email = "delete-race@example.com"
	userID := signupUser(t, client, baseURL, email)
	ctx := context.Background()
	_, verifiedHash, err := srv.store.GetUserByEmail(ctx, email)
	if err != nil {
		t.Fatalf("load hash: %v", err)
	}

	if err := srv.store.UpdatePasswordIfHash(ctx, userID, verifiedHash, "$argon2id$changed"); err != nil {
		t.Fatalf("change password: %v", err)
	}
	if err := srv.store.MarkUserDeletePendingIfPasswordHash(ctx, userID, verifiedHash); !errors.Is(err, store.ErrCredentialChanged) {
		t.Fatalf("delete after password change: err = %v, want ErrCredentialChanged", err)
	}

	if err := srv.store.LinkGoogleSubResettingPassword(ctx, userID, "sub-delete"); err != nil {
		t.Fatalf("link: %v", err)
	}
	if err := srv.store.MarkUserDeletePendingIfPasswordHash(ctx, userID, "$argon2id$changed"); !errors.Is(err, store.ErrCredentialChanged) {
		t.Fatalf("delete after Google link: err = %v, want ErrCredentialChanged", err)
	}

	if err := srv.store.SetPasswordIfEmpty(ctx, userID, "$argon2id$initial"); err != nil {
		t.Fatalf("set initial password: %v", err)
	}
	if err := srv.store.MarkUserDeletePendingIfPasswordHash(ctx, userID, ""); !errors.Is(err, store.ErrCredentialChanged) {
		t.Fatalf("email-confirmed delete after password set: err = %v, want ErrCredentialChanged", err)
	}
	if _, err := srv.store.HasPassword(ctx, userID); err != nil {
		t.Fatalf("account was deleted: %v", err)
	}

	if err := srv.store.MarkUserDeletePendingIfPasswordHash(ctx, userID, "$argon2id$initial"); err != nil {
		t.Fatalf("mark with current hash: %v", err)
	}
	if err := srv.store.DeletePendingUser(ctx, userID); err != nil {
		t.Fatalf("delete pending: %v", err)
	}
	if _, err := srv.store.HasPassword(ctx, userID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("account still present: %v", err)
	}
}

type flakyStorage struct {
	storage.Backend
	fail atomic.Bool
}

func (f *flakyStorage) DeletePrefix(ctx context.Context, prefix string) error {
	if f.fail.Load() {
		return errors.New("storage unavailable")
	}
	return f.Backend.DeletePrefix(ctx, prefix)
}

func newTestClientWithFlakyStorage(t *testing.T) (*http.Client, string, *Server, *flakyStorage) {
	t.Helper()
	dataDir := t.TempDir()
	flaky := &flakyStorage{Backend: storage.NewLocal(dataDir)}
	srv := New(Config{
		DataDir:    dataDir,
		DBPath:     filepath.Join(dataDir, "moco.sqlite"),
		CookieName: "moco_session",
		Storage:    flaky,
	})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return newJarClient(t), ts.URL, srv, flaky
}

func userHasFiles(t *testing.T, srv *Server, userID string) bool {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(srv.cfg.DataDir, "books", userID))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read user files: %v", err)
	}
	return len(entries) > 0
}

func TestRefusedAccountDeleteKeepsFiles(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	const email = "refused-delete@example.com"
	userID := signupUser(t, client, baseURL, email)
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Kept"}, "file", "k.md", []byte("# K\n"))
	ctx := context.Background()
	_, verifiedHash, err := srv.store.GetUserByEmail(ctx, email)
	if err != nil {
		t.Fatalf("load hash: %v", err)
	}
	if err := srv.store.UpdatePasswordIfHash(ctx, userID, verifiedHash, "$argon2id$changed"); err != nil {
		t.Fatalf("change password: %v", err)
	}

	if err := srv.deleteAccount(ctx, userID, verifiedHash); !errors.Is(err, store.ErrCredentialChanged) {
		t.Fatalf("delete with stale hash: err = %v, want ErrCredentialChanged", err)
	}
	if !userHasFiles(t, srv, userID) {
		t.Fatal("a refused delete removed the account's files")
	}
	if _, err := srv.store.GetUserByID(ctx, userID); err != nil {
		t.Fatalf("account is no longer usable after a refused delete: %v", err)
	}
}

func TestAccountDeleteRemovesFilesAndRow(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "accepted-delete@example.com")
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Gone"}, "file", "g.md", []byte("# G\n"))
	if !userHasFiles(t, srv, userID) {
		t.Fatal("upload stored no files")
	}

	doJSON(t, client, http.MethodDelete, baseURL+"/api/v1/auth/me", map[string]string{"password": "verysecurepass"}, http.StatusOK).Body.Close()
	if userHasFiles(t, srv, userID) {
		t.Fatal("files remain after an accepted delete")
	}
	if _, err := srv.store.HasPassword(context.Background(), userID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("account row remains: %v", err)
	}
}

func TestAccountDeleteFinishesAfterStorageFailure(t *testing.T) {
	t.Parallel()

	client, baseURL, srv, flaky := newTestClientWithFlakyStorage(t)
	const email = "pending-delete@example.com"
	userID := signupUser(t, client, baseURL, email)
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Pending"}, "file", "p.md", []byte("# P\n"))
	staleSession := newJarClient(t)
	seedCSRFCookie(t, staleSession, baseURL)
	doJSON(t, staleSession, http.MethodPost, baseURL+"/api/v1/auth/login", map[string]string{
		"email": email, "password": "verysecurepass",
	}, http.StatusOK).Body.Close()

	flaky.fail.Store(true)
	doJSON(t, client, http.MethodDelete, baseURL+"/api/v1/auth/me", map[string]string{"password": "verysecurepass"}, http.StatusAccepted).Body.Close()
	doJSON(t, newLoggedOutClient(t, baseURL), http.MethodPost, baseURL+"/api/v1/auth/login", map[string]string{
		"email": email, "password": "verysecurepass",
	}, http.StatusUnauthorized).Body.Close()
	doJSON(t, staleSession, http.MethodGet, baseURL+"/api/v1/auth/me", nil, http.StatusUnauthorized).Body.Close()

	flaky.fail.Store(false)
	srv.finishPendingAccountDeletions(context.Background())
	if userHasFiles(t, srv, userID) {
		t.Fatal("files remain after the pending delete was finished")
	}
	if _, err := srv.store.HasPassword(context.Background(), userID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("account row remains after the pending delete was finished: %v", err)
	}
}

func getBody(t *testing.T, client *http.Client, targetURL string) (int, string) {
	t.Helper()
	resp, err := client.Get(targetURL)
	if err != nil {
		t.Fatalf("get %s: %v", targetURL, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

func TestPendingDeleteHidesOwnersBooks(t *testing.T) {
	t.Parallel()

	owner, baseURL, _, flaky := newTestClientWithFlakyStorage(t)
	signupUser(t, owner, baseURL, "pending-owner@example.com")
	reader := newJarClient(t)
	signupUser(t, reader, baseURL, "pending-reader@example.com")
	publicID := uploadMultipart(t, owner, baseURL, map[string]string{"title": "PendingPublicTitle", "visibility": "public"}, "file", "pub.md", []byte("# Pub\n"))
	sharedID := uploadMultipart(t, owner, baseURL, map[string]string{"title": "PendingSharedTitle", "visibility": "private"}, "file", "sh.md", []byte("# Sh\n"))
	doJSON(t, owner, http.MethodPost, baseURL+"/api/v1/books/"+sharedID+"/shares", map[string]string{"email": "pending-reader@example.com"}, http.StatusOK).Body.Close()
	doJSON(t, reader, http.MethodPost, baseURL+"/api/v1/wishlist/"+publicID, nil, http.StatusOK).Body.Close()

	check := func(wantVisible bool) {
		t.Helper()
		for _, target := range []string{"/api/v1/books/public", "/api/v1/wishlist", "/feed.xml"} {
			if _, body := getBody(t, reader, baseURL+target); strings.Contains(body, publicID) != wantVisible {
				t.Fatalf("%s lists the public book = %v, want %v", target, !wantVisible, wantVisible)
			}
		}
		if _, body := getBody(t, reader, baseURL+"/app"); strings.Contains(body, "PendingSharedTitle") != wantVisible {
			t.Fatalf("dashboard lists the shared book = %v, want %v", !wantVisible, wantVisible)
		}
		for _, id := range []string{publicID, sharedID} {
			if status, _ := getBody(t, reader, baseURL+"/api/v1/books/"+id+"/content"); (status == http.StatusOK) != wantVisible {
				t.Fatalf("content of %s status = %d, want visible = %v", id, status, wantVisible)
			}
		}
	}
	check(true)

	flaky.fail.Store(true)
	doJSON(t, owner, http.MethodDelete, baseURL+"/api/v1/auth/me", map[string]string{"password": "verysecurepass"}, http.StatusAccepted).Body.Close()
	check(false)
}
