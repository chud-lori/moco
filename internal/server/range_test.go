package server

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"moco/internal/storage"
)

// memRangeStorage is an in-memory remote backend with ranged reads.
type memRangeStorage struct {
	objects map[string][]byte
}

func (m *memRangeStorage) Put(_ context.Context, key string, body io.Reader, _ string, _ int64) error {
	data, err := io.ReadAll(body)
	if err != nil {
		return err
	}
	m.objects[key] = data
	return nil
}

func (m *memRangeStorage) Get(_ context.Context, key string) (io.ReadCloser, error) {
	data, ok := m.objects[key]
	if !ok {
		return nil, errors.New("not found")
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}

func (m *memRangeStorage) GetRange(_ context.Context, key string, start, end int64) (io.ReadCloser, error) {
	data, ok := m.objects[key]
	if !ok {
		return nil, errors.New("not found")
	}
	return io.NopCloser(bytes.NewReader(data[start : end+1])), nil
}

func (m *memRangeStorage) Stat(_ context.Context, key string) (int64, bool, error) {
	data, ok := m.objects[key]
	return int64(len(data)), ok, nil
}

func (m *memRangeStorage) Delete(_ context.Context, key string) error {
	delete(m.objects, key)
	return nil
}

func (m *memRangeStorage) DeletePrefix(context.Context, string) error { return nil }

func (m *memRangeStorage) LocalPath(context.Context, string) (string, func(), error) {
	return "", nil, errors.ErrUnsupported
}

func TestParseByteRange(t *testing.T) {
	t.Parallel()

	const size = 10000
	tests := []struct {
		header     string
		start, end int64
		result     byteRangeResult
	}{
		{"bytes=0-1023", 0, 1023, byteRangeOK},
		{"bytes=9000-", 9000, 9999, byteRangeOK},
		{"bytes=9000-20000", 9000, 9999, byteRangeOK},
		{"bytes=-500", 9500, 9999, byteRangeOK},
		{"bytes=-20000", 0, 9999, byteRangeOK},
		{"bytes= 5-9 ", 5, 9, byteRangeOK},
		{"bytes=10000-", 0, 0, byteRangeUnsatisfiable},
		{"bytes=20000-30000", 0, 0, byteRangeUnsatisfiable},
		{"bytes=-0", 0, 0, byteRangeUnsatisfiable},
		{"bytes=0-1,5-9", 0, 0, byteRangeIgnore},
		{"bytes=9-5", 0, 0, byteRangeIgnore},
		{"bytes=abc", 0, 0, byteRangeIgnore},
		{"bytes=-", 0, 0, byteRangeIgnore},
		{"bytes=+1-5", 0, 0, byteRangeIgnore},
		{"bytes=1--5", 0, 0, byteRangeIgnore},
		{"items=0-5", 0, 0, byteRangeIgnore},
	}
	for _, tt := range tests {
		start, end, result := parseByteRange(tt.header, size)
		if result != tt.result || start != tt.start || end != tt.end {
			t.Errorf("parseByteRange(%q) = %d, %d, %d; want %d, %d, %d",
				tt.header, start, end, result, tt.start, tt.end, tt.result)
		}
	}
	if _, _, result := parseByteRange("bytes=0-", 0); result != byteRangeUnsatisfiable {
		t.Errorf("empty object: result = %d, want unsatisfiable", result)
	}
}

func TestServeBackendObjectRanges(t *testing.T) {
	t.Parallel()

	body := make([]byte, 5000)
	for i := range body {
		body[i] = byte(i % 251)
	}
	mem := &memRangeStorage{objects: map[string][]byte{"env/books/u/b/original.pdf": body}}
	srv := &Server{storage: storage.WithPrefix(mem, "env")}
	const key = "books/u/b/original.pdf"

	serve := func(headers map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/books/b/content", nil)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		srv.serveBackendObject(rec, req, key, "application/pdf", "book.pdf")
		return rec
	}

	t.Run("single range returns 206", func(t *testing.T) {
		rec := serve(map[string]string{"Range": "bytes=0-1023"})
		if rec.Code != http.StatusPartialContent {
			t.Fatalf("status = %d, want 206", rec.Code)
		}
		if got := rec.Header().Get("Content-Range"); got != "bytes 0-1023/5000" {
			t.Errorf("Content-Range = %q", got)
		}
		if got := rec.Header().Get("Content-Length"); got != "1024" {
			t.Errorf("Content-Length = %q", got)
		}
		if !bytes.Equal(rec.Body.Bytes(), body[:1024]) {
			t.Errorf("body is %d bytes and does not match the first 1024", rec.Body.Len())
		}
		if got := rec.Header().Get("Accept-Ranges"); got != "bytes" {
			t.Errorf("Accept-Ranges = %q", got)
		}
	})

	t.Run("suffix range returns tail", func(t *testing.T) {
		rec := serve(map[string]string{"Range": "bytes=-100"})
		if rec.Code != http.StatusPartialContent || !bytes.Equal(rec.Body.Bytes(), body[4900:]) {
			t.Fatalf("status = %d, body %d bytes", rec.Code, rec.Body.Len())
		}
		if got := rec.Header().Get("Content-Range"); got != "bytes 4900-4999/5000" {
			t.Errorf("Content-Range = %q", got)
		}
	})

	t.Run("unsatisfiable range returns 416", func(t *testing.T) {
		rec := serve(map[string]string{"Range": "bytes=5000-6000"})
		if rec.Code != http.StatusRequestedRangeNotSatisfiable {
			t.Fatalf("status = %d, want 416", rec.Code)
		}
		if got := rec.Header().Get("Content-Range"); got != "bytes */5000" {
			t.Errorf("Content-Range = %q", got)
		}
	})

	for name, headers := range map[string]map[string]string{
		"no range":    nil,
		"multi range": {"Range": "bytes=0-1,10-20"},
		"invalid":     {"Range": "bytes=oops"},
		"if-range":    {"Range": "bytes=0-1023", "If-Range": `"etag"`},
	} {
		t.Run(name+" returns full 200", func(t *testing.T) {
			rec := serve(headers)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200", rec.Code)
			}
			if !bytes.Equal(rec.Body.Bytes(), body) {
				t.Errorf("body is %d bytes, want the full %d", rec.Body.Len(), len(body))
			}
			if got := rec.Header().Get("Content-Length"); got != strconv.Itoa(len(body)) {
				t.Errorf("Content-Length = %q", got)
			}
			if got := rec.Header().Get("Accept-Ranges"); got != "bytes" {
				t.Errorf("Accept-Ranges = %q", got)
			}
		})
	}

	t.Run("missing object returns 404", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/x", nil)
		req.Header.Set("Range", "bytes=0-10")
		rec := httptest.NewRecorder()
		srv.serveBackendObject(rec, req, "books/u/b/missing.pdf", "application/pdf", "")
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rec.Code)
		}
	})
}
