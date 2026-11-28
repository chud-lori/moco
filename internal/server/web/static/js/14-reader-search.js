// ---------- Reader: in-book search (Cmd/Ctrl+F is browser-native; we offer "/" as a quick command) ----------
// We open a simple search modal. For markdown reader: highlight matches in the
// DOM. For EPUB: use book.search() and jump to results. For PDF: skip (pdf.js
// has built-in search via its viewer).
(function wireInBookSearch() {
  const root = document.querySelector("[data-reader]");
  if (!root) return;
  const kind = root.getAttribute("data-reader-kind");
  if (kind === "pdf") return; // skip; pdf.js has its own

  document.addEventListener("keydown", (event) => {
    if (event.key !== "/" && !(event.key === "f" && (event.metaKey || event.ctrlKey))) return;
    if (event.target.matches("input,textarea,select")) return;
    event.preventDefault();
    runReaderSearch(kind);
  });
})();

async function runReaderSearch(kind) {
  const query = await openTextPrompt({
    title: "Search this book",
    body: kind === "epub" ? "Searches across loaded chapters." : "Find any text in the markdown.",
    placeholder: "What are you looking for?",
    confirmLabel: "Search",
  });
  if (!query) return;
  if (kind === "md") return mdSearch(query);
  if (kind === "epub") return epubSearch(query);
}

function mdSearch(query) {
  const root = document.getElementById("reader-content");
  if (!root) return;
  // Strip any prior highlights
  root.querySelectorAll(".search-hit").forEach((m) => {
    const t = document.createTextNode(m.textContent);
    m.replaceWith(t);
  });
  root.normalize();

  const needle = query.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let count = 0;
  const hits = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const value = node.nodeValue || "";
    const lower = value.toLowerCase();
    if (!lower.includes(needle)) continue;
    const parts = lower.split(needle);
    const frag = document.createDocumentFragment();
    let cursor = 0;
    parts.forEach((part, i) => {
      frag.appendChild(document.createTextNode(value.slice(cursor, cursor + part.length)));
      cursor += part.length;
      if (i < parts.length - 1) {
        const span = document.createElement("mark");
        span.className = "search-hit";
        span.textContent = value.slice(cursor, cursor + needle.length);
        frag.appendChild(span);
        cursor += needle.length;
        count += 1;
      }
    });
    node.replaceWith(frag);
  }
  root.querySelectorAll(".search-hit").forEach((m) => hits.push(m));
  if (hits.length === 0) { toast(`No matches for "${query}"`, "error"); return; }
  hits[0].scrollIntoView({ block: "center", behavior: "smooth" });
  toast(`${count} match${count === 1 ? "" : "es"} for "${query}"`);
}

async function epubSearch(query) {
  const reg = window.__mocoEpubAnnotations;
  const rendition = reg?.rendition;
  if (!rendition) { toast("Reader not ready yet.", "error"); return; }
  const book = rendition.book;
  if (!book?.spine) { toast("This book doesn't expose a searchable spine.", "error"); return; }
  try {
    const all = [];
    // Search across all spine items — concurrency-light
    for (const section of book.spine.spineItems) {
      const item = await section.load(book.load.bind(book));
      const result = section.find(query);
      all.push(...(result || []));
      section.unload();
    }
    if (all.length === 0) { toast(`No matches for "${query}"`, "error"); return; }
    rendition.display(all[0].cfi);
    toast(`${all.length} match${all.length === 1 ? "" : "es"} — jumped to first.`, "success");
  } catch (err) {
    toast("Search failed.", "error");
    console.error(err);
  }
}
