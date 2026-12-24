package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"moco/internal/store"
)

func TestResetPasswordPrintsAWorkingOneTimeLink(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "moco.sqlite")
	ctx := context.Background()
	st, err := store.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	user, err := st.CreateUser(ctx, "user_cli", "cli@example.com", "$argon2id$old", time.Now().UTC())
	if err != nil {
		t.Fatalf("create user: %v", err)
	}

	var out bytes.Buffer
	if err := runResetPassword(&out, dbPath, "https://books.example/", "CLI@example.com"); err != nil {
		t.Fatalf("reset-password: %v", err)
	}
	link, err := url.Parse(strings.SplitN(out.String(), "\n", 2)[0])
	if err != nil || link.Scheme != "https" || link.Host != "books.example" || link.Path != "/reset-password" {
		t.Fatalf("printed link = %q (%v)", out.String(), err)
	}
	if !strings.Contains(out.String(), "30m0s") {
		t.Fatalf("output does not state the 30 minute validity: %q", out.String())
	}
	token := link.Query().Get("token")
	if got, err := st.CheckPasswordReset(ctx, token, time.Now().UTC()); err != nil || got != user.ID {
		t.Fatalf("printed token check = %q, %v", got, err)
	}
	if _, err := st.CheckPasswordReset(ctx, token, time.Now().UTC().Add(store.PasswordResetTTL)); err == nil {
		t.Fatal("token still valid after 30 minutes")
	}
	if _, err := st.ResetPasswordWithToken(ctx, token, "$argon2id$new", time.Now().UTC()); err != nil {
		t.Fatalf("use token: %v", err)
	}
	if _, err := st.ResetPasswordWithToken(ctx, token, "$argon2id$again", time.Now().UTC()); err == nil {
		t.Fatal("token worked twice")
	}
}

func TestResetPasswordRefusesUnknownEmailAndMissingDatabase(t *testing.T) {
	dir := t.TempDir()
	if err := runResetPassword(&bytes.Buffer{}, filepath.Join(dir, "absent.sqlite"), "", "a@example.com"); err == nil || !strings.Contains(err.Error(), "database not found") {
		t.Fatalf("missing db err = %v", err)
	}
	dbPath := filepath.Join(dir, "moco.sqlite")
	st, err := store.Open(context.Background(), dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	st.Close()
	if err := runResetPassword(&bytes.Buffer{}, dbPath, "", "nobody@example.com"); err == nil || !strings.Contains(err.Error(), "no account") {
		t.Fatalf("unknown email err = %v", err)
	}
}

func TestHTTPServerTimeouts(t *testing.T) {
	t.Parallel()

	srv := newHTTPServer("", http.NotFoundHandler())
	if srv.ReadHeaderTimeout != 10*time.Second || srv.IdleTimeout != 120*time.Second {
		t.Fatalf("ReadHeaderTimeout = %v, IdleTimeout = %v", srv.ReadHeaderTimeout, srv.IdleTimeout)
	}
	if srv.ReadTimeout != 0 || srv.WriteTimeout != 0 {
		t.Fatalf("ReadTimeout = %v, WriteTimeout = %v, want both unset", srv.ReadTimeout, srv.WriteTimeout)
	}
}

func TestSilentClientDroppedAfterHeaderTimeout(t *testing.T) {
	t.Parallel()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	srv := newHTTPServer("", http.NotFoundHandler())
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	opened := time.Now()
	_ = conn.SetReadDeadline(opened.Add(srv.ReadHeaderTimeout + 5*time.Second))
	if _, err := io.ReadAll(conn); err != nil {
		t.Fatalf("connection still open after %v: %v", time.Since(opened), err)
	}
	if elapsed := time.Since(opened); elapsed < srv.ReadHeaderTimeout-time.Second {
		t.Fatalf("connection closed after %v, before the header timeout", elapsed)
	}
}
