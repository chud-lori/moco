package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"moco/internal/storage"
	"moco/internal/store"
)

func postUploadWithKey(client *http.Client, baseURL, csrf, key, filename string, contents []byte) (int, string, error) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", filename)
	if err != nil {
		return 0, "", err
	}
	_, _ = part.Write(contents)
	_ = writer.Close()
	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/v1/books/upload", &body)
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("X-CSRF-Token", csrf)
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var payload struct {
		Book struct {
			ID string `json:"id"`
		} `json:"book"`
	}
	_ = json.Unmarshal(raw, &payload)
	return resp.StatusCode, payload.Book.ID, nil
}

func countUserBooks(t *testing.T, srv *Server, userID string) int {
	t.Helper()
	books, err := srv.store.ListBooks(context.Background(), userID)
	if err != nil {
		t.Fatalf("list books: %v", err)
	}
	return len(books)
}

func countBookDirs(t *testing.T, srv *Server, userID string) int {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(srv.cfg.DataDir, "books", userID))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read user files: %v", err)
	}
	return len(entries)
}

func TestUploadRepeatedIdempotencyKeyReturnsExistingBook(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "idem-repeat@example.com")
	csrf := csrfToken(t, client, baseURL)

	status, firstID, err := postUploadWithKey(client, baseURL, csrf, "key-repeat-1", "a.md", []byte("# A\n"))
	if err != nil || status != http.StatusCreated || firstID == "" {
		t.Fatalf("first upload: status=%d id=%q err=%v", status, firstID, err)
	}
	status, secondID, err := postUploadWithKey(client, baseURL, csrf, "key-repeat-1", "a.md", []byte("# A\n"))
	if err != nil || status != http.StatusOK {
		t.Fatalf("repeat upload: status=%d err=%v, want 200", status, err)
	}
	if secondID != firstID {
		t.Fatalf("repeat upload named %q, want %q", secondID, firstID)
	}
	if n := countUserBooks(t, srv, userID); n != 1 {
		t.Fatalf("books = %d, want 1", n)
	}

	status, otherID, err := postUploadWithKey(client, baseURL, csrf, "key-repeat-2", "a.md", []byte("# A\n"))
	if err != nil || status != http.StatusCreated || otherID == firstID {
		t.Fatalf("new key upload: status=%d id=%q err=%v", status, otherID, err)
	}
	status, _, err = postUploadWithKey(client, baseURL, csrf, "", "a.md", []byte("# A\n"))
	if err != nil || status != http.StatusCreated {
		t.Fatalf("keyless upload: status=%d err=%v", status, err)
	}
	if n := countUserBooks(t, srv, userID); n != 3 {
		t.Fatalf("books = %d, want 3", n)
	}
}

func TestUploadIdempotencyKeyIsScopedToUser(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	signupUser(t, client, baseURL, "idem-owner@example.com")
	status, ownerBook, err := postUploadWithKey(client, baseURL, csrfToken(t, client, baseURL), "shared-key", "a.md", []byte("# A\n"))
	if err != nil || status != http.StatusCreated {
		t.Fatalf("owner upload: status=%d err=%v", status, err)
	}

	other := newJarClient(t)
	otherID := signupUser(t, other, baseURL, "idem-other@example.com")
	status, otherBook, err := postUploadWithKey(other, baseURL, csrfToken(t, other, baseURL), "shared-key", "b.md", []byte("# B\n"))
	if err != nil || status != http.StatusCreated {
		t.Fatalf("other upload: status=%d err=%v, want 201", status, err)
	}
	if otherBook == ownerBook {
		t.Fatal("another user's key returned the owner's book")
	}
	if n := countUserBooks(t, srv, otherID); n != 1 {
		t.Fatalf("other user books = %d, want 1", n)
	}
}

func TestUploadRejectsMalformedIdempotencyKey(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "idem-bad@example.com")
	csrf := csrfToken(t, client, baseURL)
	for _, key := range []string{"has space", "semi;colon", strings.Repeat("k", 129)} {
		status, _, err := postUploadWithKey(client, baseURL, csrf, key, "a.md", []byte("# A\n"))
		if err != nil || status != http.StatusBadRequest {
			t.Fatalf("key %q: status=%d err=%v, want 400", key, status, err)
		}
	}
	if n := countUserBooks(t, srv, userID); n != 0 {
		t.Fatalf("books = %d, want 0", n)
	}
}

// gatedPutStorage holds every original-file Put until `want` of them have arrived.
type gatedPutStorage struct {
	storage.Backend
	mu      sync.Mutex
	arrived int
	want    int
	release chan struct{}
}

func (g *gatedPutStorage) Put(ctx context.Context, key string, body io.Reader, contentType string, size int64) error {
	if strings.Contains(key, "/original.") {
		g.mu.Lock()
		g.arrived++
		if g.arrived == g.want {
			close(g.release)
		}
		g.mu.Unlock()
		select {
		case <-g.release:
		case <-time.After(10 * time.Second):
			return errors.New("gate timed out")
		}
	}
	return g.Backend.Put(ctx, key, body, contentType, size)
}

func TestConcurrentUploadsWithSameIdempotencyKeyCreateOneBook(t *testing.T) {
	t.Parallel()

	const racers = 4
	dataDir := t.TempDir()
	gate := &gatedPutStorage{Backend: storage.NewLocal(dataDir), want: racers, release: make(chan struct{})}
	srv := New(Config{
		DataDir:    dataDir,
		DBPath:     filepath.Join(dataDir, "moco.sqlite"),
		CookieName: "moco_session",
		Storage:    gate,
	})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	client := newJarClient(t)
	userID := signupUser(t, client, ts.URL, "idem-race@example.com")
	csrf := csrfToken(t, client, ts.URL)

	type result struct {
		status int
		id     string
		err    error
	}
	results := make([]result, racers)
	var wg sync.WaitGroup
	for i := range racers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, id, err := postUploadWithKey(client, ts.URL, csrf, "race-key", "race.md", []byte("# Race\n"))
			results[i] = result{status, id, err}
		}()
	}
	wg.Wait()

	created := 0
	for i, r := range results {
		if r.err != nil {
			t.Fatalf("racer %d: %v", i, r.err)
		}
		switch r.status {
		case http.StatusCreated:
			created++
		case http.StatusOK:
		default:
			t.Fatalf("racer %d: status=%d, want 200 or 201", i, r.status)
		}
		if r.id == "" || r.id != results[0].id {
			t.Fatalf("racer %d named %q, racer 0 named %q", i, r.id, results[0].id)
		}
	}
	if created != 1 {
		t.Fatalf("201 responses = %d, want 1", created)
	}
	if n := countUserBooks(t, srv, userID); n != 1 {
		t.Fatalf("books = %d, want 1", n)
	}
	if n := countBookDirs(t, srv, userID); n != 1 {
		t.Fatalf("book storage dirs = %d, want 1 (losers' files left behind)", n)
	}
}

func TestStoreRejectsDuplicateUploadKey(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	userID := signupUser(t, client, baseURL, "idem-store@example.com")
	ctx := context.Background()
	now := time.Now().UTC()
	book := store.Book{ID: "book_a", UserID: userID, Title: "A", Format: "md", Visibility: "private", StoragePath: "x", UploadKey: "k1", CreatedAt: now, UpdatedAt: now}
	if err := srv.store.CreateBook(ctx, book); err != nil {
		t.Fatalf("first insert: %v", err)
	}
	book.ID = "book_b"
	if err := srv.store.CreateBook(ctx, book); !errors.Is(err, store.ErrDuplicateUploadKey) {
		t.Fatalf("second insert err = %v, want ErrDuplicateUploadKey", err)
	}
	got, err := srv.store.GetBookByUploadKey(ctx, userID, "k1")
	if err != nil || got.ID != "book_a" {
		t.Fatalf("lookup = %q, %v; want book_a", got.ID, err)
	}
	book.ID, book.UploadKey = "book_c", ""
	if err := srv.store.CreateBook(ctx, book); err != nil {
		t.Fatalf("keyless insert: %v", err)
	}
	book.ID = "book_d"
	if err := srv.store.CreateBook(ctx, book); err != nil {
		t.Fatalf("second keyless insert: %v", err)
	}
}

// cancelStorage reports when the original file lands, waits for the request to be cancelled, and refuses cleanup on a cancelled context.
type cancelStorage struct {
	storage.Backend
	arrived chan struct{}
	cleaned chan error
}

func (c *cancelStorage) Put(ctx context.Context, key string, body io.Reader, contentType string, size int64) error {
	if strings.Contains(key, "/original.") {
		close(c.arrived)
		select {
		case <-ctx.Done():
		case <-time.After(10 * time.Second):
			return errors.New("request was not cancelled")
		}
	}
	return c.Backend.Put(context.WithoutCancel(ctx), key, body, contentType, size)
}

func (c *cancelStorage) DeletePrefix(ctx context.Context, prefix string) error {
	err := ctx.Err()
	if err == nil {
		err = c.Backend.DeletePrefix(ctx, prefix)
	}
	c.cleaned <- err
	return err
}

func TestCancelledUploadLeavesNoFiles(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	backend := &cancelStorage{Backend: storage.NewLocal(dataDir), arrived: make(chan struct{}), cleaned: make(chan error, 1)}
	srv := New(Config{
		DataDir:    dataDir,
		DBPath:     filepath.Join(dataDir, "moco.sqlite"),
		CookieName: "moco_session",
		Storage:    backend,
	})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	client := newJarClient(t)
	userID := signupUser(t, client, ts.URL, "idem-cancel@example.com")

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreateFormFile("file", "gone.md")
	_, _ = part.Write([]byte("# Gone\n"))
	_ = writer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/v1/books/upload", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("X-CSRF-Token", csrfToken(t, client, ts.URL))
	go func() {
		<-backend.arrived
		cancel()
	}()
	if resp, err := client.Do(req); err == nil {
		resp.Body.Close()
		t.Fatalf("request finished with %d, want it cancelled", resp.StatusCode)
	}

	select {
	case err := <-backend.cleaned:
		if err != nil {
			t.Fatalf("cleanup: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("handler never cleaned up the cancelled upload")
	}
	if n := countUserBooks(t, srv, userID); n != 0 {
		t.Fatalf("books = %d, want 0", n)
	}
	if n := countBookDirs(t, srv, userID); n != 0 {
		t.Fatalf("book storage dirs = %d, want 0", n)
	}
}
