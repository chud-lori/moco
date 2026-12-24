package server

import (
	"archive/zip"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"moco/internal/store"
)

const (
	exportBurst          = 3
	exportRefillInterval = 10 * time.Minute
)

func (s *Server) handleExportHighlights(w http.ResponseWriter, r *http.Request) {
	book, user, err := s.resolveBookAccess(r, r.PathValue("id"), false)
	if err != nil || user == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "authentication required"})
		return
	}
	format := r.URL.Query().Get("format")
	if format == "" {
		format = "md"
	}
	if format != "md" && format != "json" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "format must be md or json"})
		return
	}
	items, err := s.store.ListHighlights(r.Context(), user.ID, book.ID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to load highlights"})
		return
	}
	filename := safeArchiveName(book.Title, book.ID) + " highlights." + format
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", filename))
	if format == "json" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = writeIndentedJSON(w, map[string]any{
			"book":       map[string]string{"id": book.ID, "title": book.Title, "author": book.Author},
			"exportedAt": time.Now().UTC(),
			"highlights": nonNilHighlights(items),
		})
		return
	}
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	var b strings.Builder
	writeBookHighlightsMarkdown(&b, 1, book.Title, book.Author, items)
	_, _ = io.WriteString(w, b.String())
}

// handleExportAccount streams the archive entry by entry, so a book is never held in memory.
func (s *Server) handleExportAccount(w http.ResponseWriter, r *http.Request) {
	user, err := s.requireUser(r)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "authentication required"})
		return
	}
	if !s.exportLimiter.allow(user.ID) {
		w.Header().Set("Retry-After", strconv.Itoa(int(exportRefillInterval.Seconds())))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many exports, try again in a few minutes"})
		return
	}
	ctx := r.Context()
	books, err := s.store.ListBooks(ctx, user.ID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to load books"})
		return
	}
	highlights, err := s.store.ListAllHighlights(ctx, user.ID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to load highlights"})
		return
	}
	progress, err := s.store.ListProgress(ctx, user.ID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to load progress"})
		return
	}

	now := time.Now().UTC()
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", "moco-export-"+now.Format("2006-01-02")+".zip"))
	w.Header().Set("Cache-Control", "no-store")

	zw := zip.NewWriter(w)
	fail := func(step string, err error) {
		// Headers are already sent, so the missing central directory is what tells the client it failed.
		log.Printf("export: user %s: %s: %v", user.ID, step, err)
	}
	if err := writeZipJSON(zw, "account.json", now, map[string]any{
		"email":       user.Email,
		"displayName": user.DisplayName,
		"createdAt":   user.CreatedAt,
		"exportedAt":  now,
	}); err != nil {
		fail("account.json", err)
		return
	}

	used := map[string]bool{}
	for _, book := range books {
		dir := uniqueArchiveName(used, safeArchiveName(book.Title, book.ID))
		name := safeArchiveName(downloadFilename(book.OriginalFilename, book.Format), "original."+book.Format)
		if err := s.copyBookIntoZip(r, zw, "books/"+dir+"/"+name, book, now); err != nil {
			fail("book "+book.ID, err)
			return
		}
	}

	var md strings.Builder
	md.WriteString("# Highlights\n")
	for _, group := range groupHighlightsByBook(highlights) {
		md.WriteString("\n")
		writeBookHighlightsMarkdown(&md, 2, group.title, group.author, group.items)
	}
	if err := writeZipFile(zw, "highlights.md", now, md.String()); err != nil {
		fail("highlights.md", err)
		return
	}
	if highlights == nil {
		highlights = []store.HighlightWithBook{}
	}
	if err := writeZipJSON(zw, "highlights.json", now, highlights); err != nil {
		fail("highlights.json", err)
		return
	}
	if progress == nil {
		progress = []store.ReadingProgress{}
	}
	if err := writeZipJSON(zw, "progress.json", now, progress); err != nil {
		fail("progress.json", err)
		return
	}
	if err := zw.Close(); err != nil {
		fail("close", err)
	}
}

func (s *Server) copyBookIntoZip(r *http.Request, zw *zip.Writer, name string, book store.Book, modified time.Time) error {
	rc, err := s.storage.Get(r.Context(), book.StoragePath)
	if err != nil {
		return err
	}
	defer rc.Close()
	// Books are already compressed formats, so Store skips a pointless deflate pass.
	dst, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store, Modified: modified})
	if err != nil {
		return err
	}
	_, err = io.Copy(dst, rc)
	return err
}

func writeZipFile(zw *zip.Writer, name string, modified time.Time, body string) error {
	dst, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: modified})
	if err != nil {
		return err
	}
	_, err = io.WriteString(dst, body)
	return err
}

func writeZipJSON(zw *zip.Writer, name string, modified time.Time, payload any) error {
	dst, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: modified})
	if err != nil {
		return err
	}
	return writeIndentedJSON(dst, payload)
}

func writeIndentedJSON(w io.Writer, payload any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(payload)
}

// safeArchiveName turns a user-supplied title into one path segment that cannot climb out of its folder.
func safeArchiveName(name, fallback string) string {
	cleaned := strings.Map(func(r rune) rune {
		switch {
		case r < 0x20 || r == 0x7f:
			return -1
		case strings.ContainsRune(`/\:*?"<>|`, r):
			return '_'
		}
		return r
	}, name)
	cleaned = strings.Trim(cleaned, " .")
	if len(cleaned) > 120 {
		cleaned = strings.TrimRight(truncateUTF8(cleaned, 120), " .")
	}
	if cleaned == "" {
		return fallback
	}
	return cleaned
}

func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	for max > 0 && !utf8.RuneStart(s[max]) {
		max--
	}
	return s[:max]
}

func uniqueArchiveName(used map[string]bool, name string) string {
	candidate := name
	for n := 2; used[strings.ToLower(candidate)]; n++ {
		candidate = fmt.Sprintf("%s (%d)", name, n)
	}
	used[strings.ToLower(candidate)] = true
	return candidate
}

type bookHighlights struct {
	title  string
	author string
	items  []store.Highlight
}

func groupHighlightsByBook(items []store.HighlightWithBook) []bookHighlights {
	var groups []bookHighlights
	index := map[string]int{}
	for _, item := range items {
		i, ok := index[item.BookID]
		if !ok {
			i = len(groups)
			index[item.BookID] = i
			groups = append(groups, bookHighlights{title: item.BookTitle, author: item.BookAuthor})
		}
		groups[i].items = append(groups[i].items, item.Highlight)
	}
	sort.SliceStable(groups, func(i, j int) bool { return strings.ToLower(groups[i].title) < strings.ToLower(groups[j].title) })
	return groups
}

type highlightSection struct {
	label    string
	position int // -1 when the locator carries no page or spine number
	items    []store.Highlight
}

// writeBookHighlightsMarkdown writes one book at heading depth level, its sections one level deeper.
func writeBookHighlightsMarkdown(b *strings.Builder, level int, title, author string, items []store.Highlight) {
	heading := strings.Repeat("#", level)
	fmt.Fprintf(b, "%s %s\n\n", heading, oneLine(title))
	if author != "" {
		fmt.Fprintf(b, "by %s\n\n", oneLine(author))
	}
	if len(items) == 0 {
		b.WriteString("No highlights yet.\n")
		return
	}
	for _, section := range groupHighlightsBySection(items) {
		fmt.Fprintf(b, "%s# %s\n\n", heading, section.label)
		for _, h := range section.items {
			for _, line := range strings.Split(strings.TrimSpace(h.SelectedText), "\n") {
				fmt.Fprintf(b, "> %s\n", strings.TrimRight(line, "\r"))
			}
			b.WriteString("\n")
			if note := strings.TrimSpace(h.Note); note != "" {
				fmt.Fprintf(b, "Note: %s\n\n", note)
			}
			fmt.Fprintf(b, "*%s, %s*\n\n", h.Color, h.CreatedAt.UTC().Format("2 January 2006"))
		}
	}
}

func groupHighlightsBySection(items []store.Highlight) []highlightSection {
	sorted := append([]store.Highlight(nil), items...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].CreatedAt.Before(sorted[j].CreatedAt) })
	var sections []highlightSection
	index := map[string]int{}
	for _, h := range sorted {
		label, position := locatorSection(h.Locator)
		i, ok := index[label]
		if !ok {
			i = len(sections)
			index[label] = i
			sections = append(sections, highlightSection{label: label, position: position})
		}
		sections[i].items = append(sections[i].items, h)
	}
	sort.SliceStable(sections, func(i, j int) bool {
		pi, pj := sections[i].position, sections[j].position
		if pi < 0 || pj < 0 {
			return pi >= 0 && pj < 0
		}
		return pi < pj
	})
	return sections
}

// locatorSection maps "page:12" to a page, an EPUB CFI to its spine item, and a Markdown anchor to itself.
func locatorSection(locator string) (string, int) {
	if rest, ok := strings.CutPrefix(locator, "page:"); ok {
		if n, err := strconv.Atoi(rest); err == nil {
			return "Page " + rest, n
		}
	}
	if rest, ok := strings.CutPrefix(locator, "epubcfi(/6/"); ok {
		step, _, _ := strings.Cut(rest, "!")
		step, _, _ = strings.Cut(step, "[")
		if n, err := strconv.Atoi(step); err == nil && n > 0 {
			return "Chapter " + strconv.Itoa(n/2), n
		}
	}
	if locator == "" || locator == "start" || locator == "top" {
		return "Beginning", 0
	}
	return oneLine(locator), -1
}

func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func nonNilHighlights(items []store.Highlight) []store.Highlight {
	if items == nil {
		return []store.Highlight{}
	}
	return items
}
