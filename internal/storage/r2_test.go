package storage

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func TestR2GetRangeSendsRangeHeader(t *testing.T) {
	t.Parallel()

	var gotRange, gotPath string
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotRange, gotPath = r.Header.Get("Range"), r.URL.Path
		w.Header().Set("Content-Range", "bytes 0-3/10")
		w.WriteHeader(http.StatusPartialContent)
		_, _ = io.WriteString(w, "moco")
	}))
	t.Cleanup(fake.Close)

	client := s3.New(s3.Options{
		Region:       "auto",
		BaseEndpoint: aws.String(fake.URL),
		UsePathStyle: true,
		Credentials:  credentials.NewStaticCredentialsProvider("test", "test", ""),
	})
	r2 := &R2{cfg: R2Config{Bucket: "bucket"}, client: client}

	rc, err := r2.GetRange(context.Background(), "books/u/b/original.pdf", 0, 3)
	if err != nil {
		t.Fatalf("GetRange: %v", err)
	}
	defer rc.Close()
	data, err := io.ReadAll(rc)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if gotRange != "bytes=0-3" {
		t.Errorf("Range = %q, want bytes=0-3", gotRange)
	}
	if gotPath != "/bucket/books/u/b/original.pdf" {
		t.Errorf("path = %q", gotPath)
	}
	if string(data) != "moco" {
		t.Errorf("body = %q", data)
	}
}

func TestRangeGetterOf(t *testing.T) {
	t.Parallel()

	local := NewLocal(t.TempDir())
	if RangeGetterOf(local) != nil {
		t.Error("local backend should not report ranged reads")
	}
	if RangeGetterOf(WithPrefix(local, "dev")) != nil {
		t.Error("prefixed local backend should not report ranged reads")
	}
	r2 := &R2{}
	if RangeGetterOf(r2) == nil {
		t.Error("R2 should report ranged reads")
	}
	if RangeGetterOf(WithPrefix(r2, "dev")) == nil {
		t.Error("prefixed R2 should report ranged reads")
	}
}
