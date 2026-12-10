package epub

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
	if _, _, ok := ExtractEPUBCover(context.Background(), path); ok {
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

func TestExtractEPUBCoverInflatesABadEntryOnce(t *testing.T) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	var refs strings.Builder
	for i := 0; i < 200; i++ {
		fmt.Fprintf(&refs, `<item id="c%d" href="cover.jpg" properties="cover-image"/><item id="d%d" href="COVER.JPG" properties="cover-image"/>`, i, i)
	}
	container, _ := zw.Create("META-INF/container.xml")
	_, _ = container.Write([]byte(`<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`))
	opf, _ := zw.Create("content.opf")
	_, _ = opf.Write([]byte(`<package><metadata/><manifest>` + refs.String() + `</manifest></package>`))
	img, _ := zw.CreateHeader(&zip.FileHeader{Name: "cover.jpg", Method: zip.Deflate})
	_, _ = img.Write(bytes.Repeat([]byte{0}, maxCoverEntryBytes-1))
	_ = zw.Close()

	data := buf.Bytes()
	// Corrupt the stored CRC of cover.jpg in the central directory so every read fails at EOF.
	cd := bytes.LastIndex(data, []byte("PK\x01\x02"))
	data[cd+16] ^= 0xff
	path := filepath.Join(t.TempDir(), "bad-crc.epub")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write epub: %v", err)
	}

	start := time.Now()
	if _, _, ok := ExtractEPUBCover(context.Background(), path); ok {
		t.Fatal("a cover with a bad checksum must not be returned")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("cover lookup took %v; the bad entry was re-inflated per reference", elapsed)
	}
}

func TestReadBudgetStopsAfterCancelOrExhaustion(t *testing.T) {
	path := writeEPUB(t, map[string][]byte{"a.jpg": []byte("a"), "b.jpg": []byte("b")})
	zr, err := zip.OpenReader(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer zr.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, ok := newReadBudget(ctx).read(zr.File[0], 10); ok {
		t.Fatal("a cancelled context must stop reads")
	}
	b := newReadBudget(context.Background())
	if _, ok := b.read(zr.File[0], 10); !ok {
		t.Fatal("first read should succeed")
	}
	if _, ok := b.read(zr.File[0], 10); ok {
		t.Fatal("an entry already tried must not be inflated again")
	}
	b = newReadBudget(context.Background())
	b.attempts = 1
	if _, ok := b.read(zr.File[0], 10); !ok {
		t.Fatal("first read should succeed")
	}
	if _, ok := b.read(zr.File[1], 10); ok {
		t.Fatal("read past the attempt budget should fail")
	}
}
