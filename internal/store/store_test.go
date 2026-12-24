package store

import (
	"context"
	"path/filepath"
	"testing"
)

func TestOpenSetsBusyTimeoutForEveryDSNShape(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	cases := map[string]string{
		"plain":          filepath.Join(dir, "plain.sqlite"),
		"file URI":       "file:" + filepath.Join(dir, "uri.sqlite"),
		"file URI query": "file:" + filepath.Join(dir, "uri-query.sqlite") + "?mode=rwc",
		"existing query": filepath.Join(dir, "query.sqlite") + "?_pragma=foreign_keys(1)",
	}
	for name, path := range cases {
		t.Run(name, func(t *testing.T) {
			s, err := Open(context.Background(), path)
			if err != nil {
				t.Fatalf("open %q: %v", path, err)
			}
			defer s.Close()
			// A fresh pooled connection, not the one the PRAGMA list ran on.
			s.db.SetMaxIdleConns(0)
			var timeout int
			if err := s.db.QueryRowContext(context.Background(), "PRAGMA busy_timeout").Scan(&timeout); err != nil {
				t.Fatalf("read busy_timeout: %v", err)
			}
			if timeout != 5000 {
				t.Fatalf("busy_timeout = %d, want 5000", timeout)
			}
		})
	}
}
