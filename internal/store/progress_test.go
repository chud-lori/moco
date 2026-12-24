package store

import (
	"context"
	"database/sql"
	"fmt"
	"io/fs"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"
)

func newTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(context.Background(), filepath.Join(t.TempDir(), "moco.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func seedUserAndBook(t *testing.T, s *Store, userID, bookID string) {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UTC()
	if _, err := s.CreateUser(ctx, userID, userID+"@example.com", "hash", now); err != nil {
		t.Fatalf("create user: %v", err)
	}
	if err := s.CreateBook(ctx, Book{
		ID: bookID, UserID: userID, Title: "Book", Format: "md", Visibility: "private",
		StoragePath: "books/" + bookID, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("create book: %v", err)
	}
}

func progressAt(locator string, pct float64, clientMillis int64) ReadingProgress {
	return ReadingProgress{
		UserID: "usr_a", BookID: "book_a", Locator: locator, ProgressPercent: pct,
		UpdatedAt: time.Now().UTC(), ClientUpdatedAt: clientMillis,
	}
}

func TestUpsertProgressKeepsTheLaterClientTimeInEitherOrder(t *testing.T) {
	t.Parallel()
	phone := progressAt("page:64", 64, 2_000)
	laptop := progressAt("page:20", 20, 1_000)

	for name, order := range map[string][]ReadingProgress{
		"newer first": {phone, laptop},
		"older first": {laptop, phone},
	} {
		t.Run(name, func(t *testing.T) {
			s := newTestStore(t)
			seedUserAndBook(t, s, "usr_a", "book_a")
			ctx := context.Background()

			stored, applied, err := s.UpsertProgress(ctx, order[0])
			if err != nil || !applied {
				t.Fatalf("first write: applied=%v err=%v", applied, err)
			}
			if stored.Locator != order[0].Locator {
				t.Fatalf("first write stored %q", stored.Locator)
			}
			stored, applied, err = s.UpsertProgress(ctx, order[1])
			if err != nil {
				t.Fatalf("second write: %v", err)
			}
			if wantApplied := order[1].ClientUpdatedAt > order[0].ClientUpdatedAt; applied != wantApplied {
				t.Fatalf("second write applied=%v, want %v", applied, wantApplied)
			}
			if stored.Locator != "page:64" || stored.ProgressPercent != 64 || stored.ClientUpdatedAt != 2_000 {
				t.Fatalf("stored row = %+v, want the phone's 64%%", stored)
			}
		})
	}
}

func TestUpsertProgressEqualClientTimeKeepsTheStoredRow(t *testing.T) {
	t.Parallel()
	s := newTestStore(t)
	seedUserAndBook(t, s, "usr_a", "book_a")
	ctx := context.Background()

	if _, _, err := s.UpsertProgress(ctx, progressAt("page:5", 5, 1_000)); err != nil {
		t.Fatal(err)
	}
	stored, applied, err := s.UpsertProgress(ctx, progressAt("page:6", 6, 1_000))
	if err != nil {
		t.Fatal(err)
	}
	if applied || stored.Locator != "page:5" {
		t.Fatalf("applied=%v stored=%q, want the first write kept", applied, stored.Locator)
	}
}

func TestUpsertProgressConcurrentWritesLeaveTheNewest(t *testing.T) {
	t.Parallel()
	for _, reverse := range []bool{false, true} {
		t.Run(fmt.Sprintf("reverse=%v", reverse), func(t *testing.T) {
			s := newTestStore(t)
			seedUserAndBook(t, s, "usr_a", "book_a")
			ctx := context.Background()

			const writers = 24
			start := make(chan struct{})
			var wg sync.WaitGroup
			errs := make(chan error, writers)
			for i := 1; i <= writers; i++ {
				millis := int64(i)
				if reverse {
					millis = int64(writers + 1 - i)
				}
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					_, _, err := s.UpsertProgress(ctx, progressAt(fmt.Sprintf("page:%d", millis), float64(millis), millis))
					errs <- err
				}()
			}
			close(start)
			wg.Wait()
			close(errs)
			for err := range errs {
				if err != nil {
					t.Fatalf("concurrent write: %v", err)
				}
			}

			got, err := s.GetProgress(ctx, "usr_a", "book_a")
			if err != nil {
				t.Fatal(err)
			}
			if got.ClientUpdatedAt != writers || got.Locator != fmt.Sprintf("page:%d", writers) {
				t.Fatalf("final row = %+v, want the write stamped %d", got, writers)
			}
		})
	}
}

func TestMigrationBackfillsProgressClientTimeFromUpdatedAt(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "old.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	s := &Store{db: db}

	entries, err := fs.ReadDir(migrationFiles, "migrations")
	if err != nil {
		t.Fatal(err)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, entry := range entries {
		if entry.Name() >= "0014" {
			break
		}
		body, _ := fs.ReadFile(migrationFiles, "migrations/"+entry.Name())
		if _, err := db.ExecContext(ctx, string(body)); err != nil {
			t.Fatalf("%s: %v", entry.Name(), err)
		}
	}
	seedUserAndBook(t, s, "usr_a", "book_a")
	updatedAt := time.Date(2026, 12, 24, 8, 1, 2, 123456789, time.UTC)
	if _, err := db.ExecContext(ctx, `
		INSERT INTO reading_progress (id, user_id, book_id, locator, progress_percent, updated_at)
		VALUES ('prog_1', 'usr_a', 'book_a', 'page:3', 3, ?)`, updatedAt.Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}

	if err := s.migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	if err := s.migrate(ctx); err != nil {
		t.Fatalf("second migrate: %v", err)
	}
	got, err := s.GetProgress(ctx, "usr_a", "book_a")
	if err != nil {
		t.Fatal(err)
	}
	if got.ClientUpdatedAt != updatedAt.UnixMilli() {
		t.Fatalf("backfilled client_updated_at = %d, want %d", got.ClientUpdatedAt, updatedAt.UnixMilli())
	}
}

func TestPutReaderSettingsKeepsTheLaterCopy(t *testing.T) {
	t.Parallel()
	s := newTestStore(t)
	seedUserAndBook(t, s, "usr_a", "book_a")
	ctx := context.Background()

	if _, err := s.GetReaderSettings(ctx, "usr_a"); err != ErrNotFound {
		t.Fatalf("empty settings err = %v, want ErrNotFound", err)
	}
	if _, err := s.PutReaderSettings(ctx, "usr_a", ReaderSettings{Settings: []byte(`{"theme":"night"}`), ClientUpdatedAt: 2_000}); err != nil {
		t.Fatal(err)
	}
	stored, err := s.PutReaderSettings(ctx, "usr_a", ReaderSettings{Settings: []byte(`{"theme":"paper"}`), ClientUpdatedAt: 1_000})
	if err != nil {
		t.Fatal(err)
	}
	if string(stored.Settings) != `{"theme":"night"}` || stored.ClientUpdatedAt != 2_000 {
		t.Fatalf("stored = %s @%d, want the later night theme", stored.Settings, stored.ClientUpdatedAt)
	}
}
