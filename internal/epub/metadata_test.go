package epub

import (
	"archive/zip"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func writeEPUB(t *testing.T, entries map[string][]byte) string {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range entries {
		f, err := zw.Create(name)
		if err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
		_, _ = f.Write(body)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	path := filepath.Join(t.TempDir(), "book.epub")
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatalf("write epub: %v", err)
	}
	return path
}

func TestExtractEPUBMetadataRejectsOversizedOPF(t *testing.T) {
	path := writeEPUB(t, map[string][]byte{
		"content.opf": bytes.Repeat([]byte(" "), maxXMLEntryBytes+1),
	})
	if _, err := ExtractEPUBMetadata(path); !errors.Is(err, ErrEntryTooLarge) {
		t.Fatalf("err = %v, want ErrEntryTooLarge", err)
	}
}

func TestExtractEPUBMetadataRejectsOversizedContainer(t *testing.T) {
	path := writeEPUB(t, map[string][]byte{
		"META-INF/container.xml": bytes.Repeat([]byte(" "), maxXMLEntryBytes+1),
		"content.opf":            []byte(`<package><metadata><title>T</title></metadata></package>`),
	})
	if _, err := ExtractEPUBMetadata(path); !errors.Is(err, ErrEntryTooLarge) {
		t.Fatalf("err = %v, want ErrEntryTooLarge", err)
	}
}

func TestExtractEPUBCoverSkipsOversizedImage(t *testing.T) {
	path := writeEPUB(t, map[string][]byte{
		"cover.jpg": bytes.Repeat([]byte{0}, maxCoverEntryBytes+1),
	})
	if _, _, ok := ExtractEPUBCover(path); ok {
		t.Fatal("oversized cover should not be returned")
	}
}

func TestReadZipFileEnforcesLimitBeyondDeclaredSize(t *testing.T) {
	path := writeEPUB(t, map[string][]byte{"a.xml": bytes.Repeat([]byte("x"), 100)})
	zr, err := zip.OpenReader(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer zr.Close()
	if _, err := readZipFile(zr.File[0], 50); !errors.Is(err, ErrEntryTooLarge) {
		t.Fatalf("err = %v, want ErrEntryTooLarge", err)
	}
	zr.File[0].UncompressedSize64 = 10
	if _, err := readZipFile(zr.File[0], 50); err == nil {
		t.Fatal("a header that understates the size must not let the read pass")
	}
}
