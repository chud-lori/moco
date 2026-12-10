//go:build unix

package epub

import (
	"bytes"
	"context"
	"os/exec"
	"testing"
	"time"
)

func TestConverterCommandKillsTheProcessGroupOnCancel(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("sh not available")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	cmd, stop := ConverterCommand(ctx, sh, "-c", "sleep 30 & sleep 30")
	defer stop()
	var out bytes.Buffer
	cmd.Stdout = &out

	start := time.Now()
	if err := cmd.Run(); err == nil {
		t.Fatal("a cancelled converter should report an error")
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("converter outlived its context by %v; the child kept the pipe open", elapsed)
	}
}
