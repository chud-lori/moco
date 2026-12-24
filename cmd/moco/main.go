package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/joho/godotenv"

	"moco/internal/server"
	"moco/internal/storage"
	"moco/internal/store"
)

func main() {
	migrate := flag.Bool("migrate-storage", false, "copy local var/books/ files into the configured remote storage backend, then exit")
	flag.Parse()

	// Load .env file if present. Production envs usually pass real env vars.
	_ = godotenv.Load()

	addr := os.Getenv("MOCO_ADDR")
	if addr == "" {
		addr = ":8080"
	}

	dataDir := os.Getenv("MOCO_DATA_DIR")
	if dataDir == "" {
		dataDir = "var"
	}

	if flag.Arg(0) == "reset-password" {
		if flag.NArg() != 2 {
			log.Fatal("usage: moco reset-password <email>")
		}
		dbPath := os.Getenv("MOCO_DB_PATH")
		if dbPath == "" {
			dbPath = filepath.Join(dataDir, "moco.sqlite")
		}
		if err := runResetPassword(os.Stdout, dbPath, os.Getenv("MOCO_PUBLIC_URL"), flag.Arg(1)); err != nil {
			log.Fatalf("reset-password: %v", err)
		}
		return
	}

	backend, kind, err := buildStorageBackend(dataDir)
	if err != nil {
		log.Fatalf("storage backend: %v", err)
	}
	if prefix := strings.TrimSpace(os.Getenv("MOCO_STORAGE_PREFIX")); prefix != "" {
		backend = storage.WithPrefix(backend, prefix)
		kind += " [prefix=" + prefix + "]"
	}
	log.Printf("storage backend: %s", kind)

	srv := server.New(server.Config{
		Addr:               addr,
		DataDir:            dataDir,
		DBPath:             os.Getenv("MOCO_DB_PATH"),
		CookieName:         "moco_session",
		SecureCookies:      envBool("MOCO_SECURE_COOKIES"),
		PublicURL:          os.Getenv("MOCO_PUBLIC_URL"),
		Storage:            backend,
		StorageBaseDir:     dataDir,
		GoogleClientID:     os.Getenv("GOOGLE_OAUTH_CLIENT_ID"),
		GoogleClientSecret: os.Getenv("GOOGLE_OAUTH_CLIENT_SECRET"),
		GoogleRedirectURL:  os.Getenv("GOOGLE_OAUTH_REDIRECT_URL"),
	})

	if *migrate {
		log.Printf("running storage migration…")
		if err := srv.MigrateLocalToBackend(context.Background()); err != nil {
			log.Fatalf("migration failed: %v", err)
		}
		log.Printf("migration complete")
		return
	}

	log.Printf("moco listening on %s", addr)
	if err := newHTTPServer(addr, srv.Handler()).ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

// No Read/WriteTimeout: a body deadline would cut off large transfers on slow connections.
func newHTTPServer(addr string, h http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
}

// buildStorageBackend picks the storage backend based on MOCO_STORAGE.
// Default is "local" — so dev environments are safe to run with R2 creds
// sitting in .env without accidentally writing to the real bucket.
// Set MOCO_STORAGE=r2 in production to opt into the bucket.
func buildStorageBackend(dataDir string) (storage.Backend, string, error) {
	mode := strings.ToLower(strings.TrimSpace(os.Getenv("MOCO_STORAGE")))
	if mode == "" {
		mode = "local"
	}

	switch mode {
	case "local":
		return storage.NewLocal(dataDir), "local", nil
	case "r2":
		cfg := storage.R2Config{
			AccountID:       os.Getenv("MOCO_R2_ACCOUNT_ID"),
			AccessKeyID:     os.Getenv("MOCO_R2_ACCESS_KEY_ID"),
			SecretAccessKey: os.Getenv("MOCO_R2_SECRET_ACCESS_KEY"),
			Bucket:          os.Getenv("MOCO_R2_BUCKET"),
		}
		backend, err := storage.NewR2(context.Background(), cfg)
		if err != nil {
			return nil, "", err
		}
		return backend, "r2 (bucket=" + cfg.Bucket + ")", nil
	default:
		return nil, "", fmt.Errorf("unknown MOCO_STORAGE value %q (expected \"local\" or \"r2\")", mode)
	}
}

// runResetPassword prints a one-time reset link for the operator to pass on to the reader.
func runResetPassword(out io.Writer, dbPath, publicURL, email string) error {
	if strings.TrimSpace(email) == "" {
		return errors.New("usage: moco reset-password <email>")
	}
	// store.Open would create an empty database at a wrong path and then report "no account".
	if _, err := os.Stat(dbPath); err != nil {
		return fmt.Errorf("database not found at %s (set MOCO_DATA_DIR or MOCO_DB_PATH): %w", dbPath, err)
	}
	ctx := context.Background()
	st, err := store.Open(ctx, dbPath)
	if err != nil {
		return err
	}
	defer st.Close()
	user, _, err := st.GetUserByEmail(ctx, email)
	if errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("no account with email %q", email)
	}
	if err != nil {
		return err
	}
	token, err := st.CreatePasswordReset(ctx, user.ID, time.Now().UTC())
	if err != nil {
		return err
	}
	link := strings.TrimRight(publicURL, "/") + "/reset-password?token=" + url.QueryEscape(token)
	fmt.Fprintln(out, link)
	fmt.Fprintf(out, "Single use, valid for %s. Earlier links for %s no longer work.\n", store.PasswordResetTTL, user.Email)
	if publicURL == "" {
		fmt.Fprintln(out, "MOCO_PUBLIC_URL is not set, so put this server's address in front of the link.")
	}
	return nil
}

func envBool(key string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}
