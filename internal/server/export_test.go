package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"moco/internal/storage"
	"moco/internal/store"
)

func createHighlight(t *testing.T, client *http.Client, baseURL, bookID string, payload map[string]string) store.Highlight {
	t.Helper()
	var created struct {
		Highlight store.Highlight `json:"highlight"`
	}
	decodeBody(t, doJSON(t, client, http.MethodPost, baseURL+"/api/v1/books/"+bookID+"/highlights", payload, http.StatusCreated), &created)
	return created.Highlight
}

func TestHighlightExportMarkdownAndJSON(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	signupUser(t, client, baseURL, "export-hl@example.com")
	bookID := uploadMultipart(t, client, baseURL, map[string]string{"title": "Field Notes", "visibility": "private"}, "file", "f.md", []byte("# F\n"))
	first := createHighlight(t, client, baseURL, bookID, map[string]string{
		"locator": "page:12", "selectedText": "Second page quote.", "color": "sage", "note": "check this later",
	})
	createHighlight(t, client, baseURL, bookID, map[string]string{
		"locator": "page:3", "selectedText": "Line one\nline two", "color": "amber",
	})

	status, md := getBody(t, client, baseURL+"/api/v1/books/"+bookID+"/highlights/export?format=md")
	if status != http.StatusOK {
		t.Fatalf("md export status = %d", status)
	}
	for _, want := range []string{"# Field Notes", "## Page 3", "## Page 12", "> Second page quote.", "> Line one\n> line two", "Note: check this later", "*sage, "} {
		if !strings.Contains(md, want) {
			t.Fatalf("markdown export missing %q:\n%s", want, md)
		}
	}
	if strings.Index(md, "## Page 3") > strings.Index(md, "## Page 12") {
		t.Fatalf("pages are not in reading order:\n%s", md)
	}

	resp := doJSON(t, client, http.MethodGet, baseURL+"/api/v1/books/"+bookID+"/highlights/export?format=json", nil, http.StatusOK)
	if cd := resp.Header.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment;") || !strings.Contains(cd, ".json") {
		t.Fatalf("json Content-Disposition = %q", cd)
	}
	var exported struct {
		Highlights []store.Highlight `json:"highlights"`
	}
	decodeBody(t, resp, &exported)
	var listed struct {
		Items []store.Highlight `json:"items"`
	}
	decodeBody(t, doJSON(t, client, http.MethodGet, baseURL+"/api/v1/books/"+bookID+"/highlights", nil, http.StatusOK), &listed)
	if len(exported.Highlights) != 2 || len(listed.Items) != 2 {
		t.Fatalf("exported %d, listed %d highlights", len(exported.Highlights), len(listed.Items))
	}
	for i := range listed.Items {
		if exported.Highlights[i] != listed.Items[i] {
			t.Fatalf("json export does not round-trip: %+v vs %+v", exported.Highlights[i], listed.Items[i])
		}
	}
	if got := exported.Highlights[1]; got.ID != first.ID || got.Note != "check this later" || got.Color != "sage" || got.Locator != "page:12" {
		t.Fatalf("raw fields lost: %+v", got)
	}

	doJSON(t, client, http.MethodGet, baseURL+"/api/v1/books/"+bookID+"/highlights/export?format=xml", nil, http.StatusBadRequest).Body.Close()
	if status, _ := getBody(t, newJarClient(t), baseURL+"/api/v1/books/"+bookID+"/highlights/export"); status != http.StatusUnauthorized {
		t.Fatalf("anonymous export status = %d", status)
	}
}

func TestLocatorSectionGroupsByPageAndChapter(t *testing.T) {
	t.Parallel()

	cases := map[string]string{
		"page:7":                       "Page 7",
		"epubcfi(/6/8!/4/2/1:0,/1:20)": "Chapter 4",
		"epubcfi(/6/4[ch01]!/4/2/1:0)": "Chapter 2",
		"start":                        "Beginning",
		"intro-1":                      "intro-1",
	}
	for locator, want := range cases {
		if got, _ := locatorSection(locator); got != want {
			t.Fatalf("locatorSection(%q) = %q, want %q", locator, got, want)
		}
	}
}

func TestSafeArchiveNameBlocksTraversal(t *testing.T) {
	t.Parallel()

	for _, title := range []string{"../../x", "..", "/etc/passwd", `..\..\win`, "a/../../b", " . ", "ok\x00name"} {
		got := safeArchiveName(title, "fallback")
		if got == "" || got == "." || got == ".." || strings.ContainsAny(got, `/\`) || strings.ContainsRune(got, 0) {
			t.Fatalf("safeArchiveName(%q) = %q", title, got)
		}
	}
	if got := safeArchiveName(strings.Repeat("é", 100), "x"); len(got) > 120 || !strings.HasPrefix(got, "é") {
		t.Fatalf("long title cut badly: %q", got)
	}
	for _, reserved := range []string{"CON", "con", "Nul.md", "com1", "LPT9.epub", "aux.tar.gz"} {
		if got := safeArchiveName(reserved, "x"); got != "_"+reserved {
			t.Fatalf("safeArchiveName(%q) = %q, want the reserved name prefixed", reserved, got)
		}
	}
	for _, fine := range []string{"COM0", "COM10", "CONSOLE", "Lpt", "nul-and-void"} {
		if got := safeArchiveName(fine, "x"); got != fine {
			t.Fatalf("safeArchiveName(%q) = %q, want it unchanged", fine, got)
		}
	}
}

func readZip(t *testing.T, body []byte) map[string][]byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("open zip: %v", err)
	}
	files := map[string][]byte{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open %s: %v", f.Name, err)
		}
		data, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatalf("read %s: %v", f.Name, err)
		}
		files[f.Name] = data
	}
	return files
}

func TestAccountArchiveHoldsBooksHighlightsAndProgress(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	signupUser(t, client, baseURL, "archive@example.com")
	contents := []byte("# Escape attempt\n\nBody text.\n")
	evilID := uploadMultipart(t, client, baseURL, map[string]string{"title": "../../x", "visibility": "private"}, "file", "../../evil.md", contents)
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Twin", "visibility": "private"}, "file", "a.md", []byte("# A\n"))
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Twin", "visibility": "private"}, "file", "b.md", []byte("# B\n"))
	createHighlight(t, client, baseURL, evilID, map[string]string{"locator": "start", "selectedText": "Body text.", "note": "kept"})
	doJSON(t, client, http.MethodPut, baseURL+"/api/v1/books/"+evilID+"/progress", map[string]any{"locator": "start", "progressPercent": 30}, http.StatusOK).Body.Close()

	resp := doJSON(t, client, http.MethodGet, baseURL+"/api/v1/me/export", nil, http.StatusOK)
	if ct := resp.Header.Get("Content-Type"); ct != "application/zip" {
		t.Fatalf("archive content-type = %q", ct)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	files := readZip(t, body)

	for name := range files {
		if strings.HasPrefix(name, "/") || strings.Contains(name, `\`) || filepath.Clean(name) != name || strings.HasPrefix(filepath.Clean(name), "..") {
			t.Fatalf("unsafe entry name %q", name)
		}
		for _, segment := range strings.Split(name, "/") {
			if segment == ".." || segment == "." {
				t.Fatalf("entry %q has a traversal segment", name)
			}
		}
	}
	var bookEntries []string
	for name, data := range files {
		if strings.HasPrefix(name, "books/") {
			bookEntries = append(bookEntries, name)
			if bytes.Equal(data, contents) && !strings.HasSuffix(name, ".md") {
				t.Fatalf("book entry lost its extension: %q", name)
			}
		}
	}
	if len(bookEntries) != 3 {
		t.Fatalf("book entries = %v, want 3 (same-title books must not collide)", bookEntries)
	}
	found := false
	for _, name := range bookEntries {
		if bytes.Equal(files[name], contents) {
			found = true
		}
	}
	if !found {
		t.Fatalf("original file bytes missing from %v", bookEntries)
	}

	account := string(files["account.json"])
	if !strings.Contains(account, "archive@example.com") {
		t.Fatalf("account.json = %s", account)
	}
	for _, leak := range []string{"argon2", "password", "Hash"} {
		if strings.Contains(account, leak) {
			t.Fatalf("account.json leaks %q: %s", leak, account)
		}
	}
	if !strings.Contains(string(files["highlights.md"]), "> Body text.") || !strings.Contains(string(files["highlights.md"]), "Note: kept") {
		t.Fatalf("highlights.md = %s", files["highlights.md"])
	}
	var highlights []store.HighlightWithBook
	if err := json.Unmarshal(files["highlights.json"], &highlights); err != nil || len(highlights) != 1 || highlights[0].Note != "kept" {
		t.Fatalf("highlights.json = %s (%v)", files["highlights.json"], err)
	}
	var progress []store.ReadingProgress
	if err := json.Unmarshal(files["progress.json"], &progress); err != nil || len(progress) != 1 || progress[0].ProgressPercent != 30 {
		t.Fatalf("progress.json = %s (%v)", files["progress.json"], err)
	}
}

func TestAccountArchiveIsRateLimitedPerUser(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	signupUser(t, client, baseURL, "archive-limit@example.com")
	for i := 0; i < exportBurst; i++ {
		doJSON(t, client, http.MethodGet, baseURL+"/api/v1/me/export", nil, http.StatusOK).Body.Close()
	}
	resp := doJSON(t, client, http.MethodGet, baseURL+"/api/v1/me/export", nil, http.StatusTooManyRequests)
	resp.Body.Close()
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After")
	}
	if status, _ := getBody(t, newJarClient(t), baseURL+"/api/v1/me/export"); status != http.StatusUnauthorized {
		t.Fatalf("anonymous archive status = %d", status)
	}
}

// gatedStorage serves every book as a large object that stalls halfway until released.
type gatedStorage struct {
	storage.Backend
	release chan struct{}
}

const gatedChunk = 1 << 20

func (g *gatedStorage) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	if !strings.HasPrefix(key, "books/") || !strings.Contains(key, "/original") {
		return g.Backend.Get(ctx, key)
	}
	pr, pw := io.Pipe()
	go func() {
		chunk := bytes.Repeat([]byte("a"), gatedChunk)
		if _, err := pw.Write(chunk); err != nil {
			return
		}
		select {
		case <-g.release:
		case <-ctx.Done():
			pw.CloseWithError(ctx.Err())
			return
		}
		_, _ = pw.Write(chunk)
		pw.Close()
	}()
	return pr, nil
}

func TestAccountArchiveStreamsBeforeTheBookIsRead(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	gated := &gatedStorage{Backend: storage.NewLocal(dataDir), release: make(chan struct{})}
	srv := New(Config{
		DataDir:    dataDir,
		DBPath:     filepath.Join(dataDir, "moco.sqlite"),
		CookieName: "moco_session",
		Storage:    gated,
	})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	client := newJarClient(t)
	signupUser(t, client, ts.URL, "archive-stream@example.com")
	uploadMultipart(t, client, ts.URL, map[string]string{"title": "Big", "visibility": "private"}, "file", "big.md", []byte("# Big\n"))

	resp := doJSON(t, client, http.MethodGet, ts.URL+"/api/v1/me/export", nil, http.StatusOK)
	defer resp.Body.Close()
	got := make([]byte, gatedChunk/2)
	done := make(chan error, 1)
	go func() {
		_, err := io.ReadFull(resp.Body, got)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("read the first half MB: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no archive bytes arrived while the book was still being read; the response is buffered")
	}
	close(gated.release)
	rest, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read rest: %v", err)
	}
	files := readZip(t, append(got, rest...))
	var data []byte
	for name, body := range files {
		if strings.HasPrefix(name, "books/Big (") && strings.HasSuffix(name, ")/big.md") {
			data = body
		}
	}
	if len(data) != 2*gatedChunk {
		t.Fatalf("book entry has %d bytes, want %d (entries %d)", len(data), 2*gatedChunk, len(files))
	}
}

func TestSettingsReaderAndDeleteDialogLinkTheExports(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	signupUser(t, client, baseURL, "export-links@example.com")
	bookID := uploadMultipart(t, client, baseURL, map[string]string{"title": "Linked", "visibility": "private"}, "file", "l.md", []byte("# L\n"))
	assertReaderContains(t, client, baseURL+"/settings", `href="/api/v1/me/export"`)
	assertReaderContains(t, client, baseURL+"/books/"+bookID+"/read", "/api/v1/books/"+bookID+"/highlights/export?format=md")
	assertReaderContains(t, client, baseURL+"/static/app.js", `link: { href: "/api/v1/me/export", label: "Download your data first"`)
}

// failingStorage serves a book's first bytes and then breaks the stream.
type failingStorage struct {
	storage.Backend
}

func (f *failingStorage) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	if !strings.Contains(key, "/original") {
		return f.Backend.Get(ctx, key)
	}
	return io.NopCloser(io.MultiReader(bytes.NewReader(bytes.Repeat([]byte("a"), 64<<10)), iotestErrReader{})), nil
}

type iotestErrReader struct{}

func (iotestErrReader) Read([]byte) (int, error) { return 0, errors.New("storage stream broke") }

func newExportTestServer(t *testing.T, wrap func(storage.Backend) storage.Backend) (*http.Client, string, *Server) {
	t.Helper()
	dataDir := t.TempDir()
	srv := New(Config{
		DataDir:    dataDir,
		DBPath:     filepath.Join(dataDir, "moco.sqlite"),
		CookieName: "moco_session",
		Storage:    wrap(storage.NewLocal(dataDir)),
	})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return newJarClient(t), ts.URL, srv
}

func TestAccountArchiveFailureResetsTheDownload(t *testing.T) {
	t.Parallel()

	client, baseURL, _ := newExportTestServer(t, func(b storage.Backend) storage.Backend { return &failingStorage{Backend: b} })
	signupUser(t, client, baseURL, "archive-broken@example.com")
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Broken", "visibility": "private"}, "file", "broken.md", []byte("# B\n"))

	resp, err := client.Get(baseURL + "/api/v1/me/export")
	if err != nil {
		return // a reset before the status line is also a failed download
	}
	defer resp.Body.Close()
	if _, err := io.ReadAll(resp.Body); err == nil {
		t.Fatalf("a broken archive downloaded cleanly with status %d", resp.StatusCode)
	}
}

func TestAccountArchiveSkipsAndListsMissingBooks(t *testing.T) {
	t.Parallel()

	client, baseURL, srv := newTestClientWithServer(t)
	signupUser(t, client, baseURL, "archive-missing@example.com")
	goneID := uploadMultipart(t, client, baseURL, map[string]string{"title": "Lost Book", "visibility": "private"}, "file", "lost.md", []byte("# Lost\n"))
	uploadMultipart(t, client, baseURL, map[string]string{"title": "Kept Book", "visibility": "private"}, "file", "kept.md", []byte("# Kept\n"))
	ctx := context.Background()
	gone, err := srv.store.GetBookAny(ctx, goneID)
	if err != nil {
		t.Fatalf("load book: %v", err)
	}
	if err := srv.storage.Delete(ctx, gone.StoragePath); err != nil {
		t.Fatalf("delete stored file: %v", err)
	}

	resp := doJSON(t, client, http.MethodGet, baseURL+"/api/v1/me/export", nil, http.StatusOK)
	body, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil {
		t.Fatalf("read archive: %v", err)
	}
	files := readZip(t, body)
	missing := string(files["MISSING.txt"])
	if !strings.Contains(missing, "Lost Book") || !strings.Contains(missing, goneID) || strings.Contains(missing, "Kept Book") {
		t.Fatalf("MISSING.txt = %q", missing)
	}
	kept := false
	for name, data := range files {
		if strings.HasPrefix(name, "books/Lost Book") {
			t.Fatalf("missing book still has an entry %q", name)
		}
		if strings.HasPrefix(name, "books/Kept Book (") && string(data) == "# Kept\n" {
			kept = true
		}
	}
	if !kept || files["highlights.json"] == nil || files["progress.json"] == nil {
		t.Fatalf("archive stopped at the missing book: %d entries", len(files))
	}
}

func TestAccountArchiveRefusesCrossSiteRequests(t *testing.T) {
	t.Parallel()

	client, baseURL := newTestClient(t)
	signupUser(t, client, baseURL, "archive-csrf@example.com")
	get := func(site string) int {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, baseURL+"/api/v1/me/export", nil)
		if site != "" {
			req.Header.Set("Sec-Fetch-Site", site)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("export request: %v", err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		return resp.StatusCode
	}
	for i := 0; i < exportBurst+2; i++ {
		for _, site := range []string{"cross-site", "same-site"} {
			if status := get(site); status != http.StatusForbidden {
				t.Fatalf("Sec-Fetch-Site %s status = %d, want 403", site, status)
			}
		}
	}
	for _, site := range []string{"same-origin", "none", ""} {
		if status := get(site); status != http.StatusOK {
			t.Fatalf("Sec-Fetch-Site %q status = %d after refused cross-site attempts, want 200", site, status)
		}
	}
}
