package server

import (
	"os/exec"
	"testing"
)

func TestUploadRetryLogic(t *testing.T) {
	t.Parallel()

	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("frontend retry logic NOT tested: node not found on PATH")
	}
	out, err := exec.Command(node, "testdata/upload-retry.test.mjs", "web/static/js/03-upload.js").CombinedOutput()
	if err != nil {
		t.Fatalf("upload retry tests failed: %v\n%s", err, out)
	}
}
