// ---------- PDF continuous-scroll viewer ----------
// Spawned from the PDF reader's settings panel. Renders all pages
// stacked vertically with lazy rendering (IntersectionObserver), pinch
// + button zoom, and a minimal toolbar. Page-note button still works —
// uses whichever page is most-visible in the viewport.
//
// Memory: only pages within ~1 viewport of the visible area are rendered;
// far-away pages have their canvas cleared. A 700-page PDF stays under
// ~50MB of canvas memory regardless of length.
async function openPdfContinuousScroll(pdf, startPage, bookID, isGuest, triggerPageNote, onClose) {
  if (document.querySelector(".pdf-fullscreen")) return;

  const overlay = document.createElement("div");
  overlay.className = "pdf-fullscreen";
  overlay.innerHTML = `
    <header class="pdf-fs-toolbar">
      <button class="pdf-fs-btn" data-pdf-fs-close type="button" aria-label="Exit fullscreen" title="Exit fullscreen (Esc)">×</button>
      <span class="pdf-fs-pageind"><input type="number" data-pdf-fs-page-input min="1" value="${startPage}" /> <span data-pdf-fs-page-total>/ ${pdf.numPages}</span></span>
      <span class="pdf-fs-spacer"></span>
      <button class="pdf-fs-btn" data-pdf-fs-zoom-out type="button" aria-label="Zoom out" title="Zoom out">−</button>
      <span class="pdf-fs-zoom" data-pdf-fs-zoom>100%</span>
      <button class="pdf-fs-btn" data-pdf-fs-zoom-in type="button" aria-label="Zoom in" title="Zoom in">+</button>
    </header>
    <div class="pdf-fs-scroll" data-pdf-fs-scroll>
      <div class="pdf-fs-pages" data-pdf-fs-pages></div>
    </div>
  `;
  document.body.appendChild(overlay);
  document.body.classList.add("pdf-fs-active");

  // Best-effort native fullscreen on the overlay so browser chrome hides
  // too — matches archive.org's reader. Some browsers (mobile Safari,
  // privacy modes, headless test runners) reject or hang on the request;
  // we fire-and-forget so the overlay finishes setup either way. The
  // close handler reads `usingBrowserFullscreen` lazily so it doesn't
  // matter when this resolves.
  let usingBrowserFullscreen = false;
  (async () => {
    try {
      if (overlay.requestFullscreen) {
        await overlay.requestFullscreen();
        usingBrowserFullscreen = true;
      } else if (overlay.webkitRequestFullscreen) {
        overlay.webkitRequestFullscreen();
        usingBrowserFullscreen = true;
      }
    } catch (_) { /* fullscreen not available — overlay still works */ }
  })();

  const dpr = window.devicePixelRatio || 1;
  const pagesEl = overlay.querySelector("[data-pdf-fs-pages]");
  const scrollEl = overlay.querySelector("[data-pdf-fs-scroll]");
  const pageInput = overlay.querySelector("[data-pdf-fs-page-input]");
  const zoomDisp = overlay.querySelector("[data-pdf-fs-zoom]");

  // Compute fit-width base scale from page 1's natural width. Most PDFs
  // have uniform page sizes; mixed-size PDFs still look fine because
  // each placeholder gets its own per-page aspect (set on first render).
  const firstPage = await pdf.getPage(1);
  const firstVp = firstPage.getViewport({ scale: 1 });
  // pagesEl.clientWidth is read BEFORE native fullscreen has resolved
  // (we fire-and-forget the request) so on wide displays the initial
  // baseScale is measured against the smaller pre-fullscreen viewport
  // and pages end up rendered larger than the actual fullscreen width.
  // The fullscreenchange + resize listeners below recompute as soon as
  // the real viewport is known.
  function fitBaseScale() {
    const w = pagesEl.clientWidth;
    if (w <= 0) return 1;
    const next = (w - 32) / firstVp.width;
    return next > 0 ? next : 1;
  }
  let baseScale = fitBaseScale();
  let zoom = 1.0;
  let mostVisiblePage = startPage;

  // Build placeholders sized to the first page's aspect ratio. Each will
  // be swapped for a real <canvas> when it scrolls into view.
  const placeholders = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const ph = document.createElement("div");
    ph.className = "pdf-fs-page";
    ph.dataset.pageNum = String(i);
    placeholders.push(ph);
    pagesEl.appendChild(ph);
  }
  function applyPlaceholderSizes() {
    const s = baseScale * zoom;
    placeholders.forEach((ph) => {
      ph.style.width = `${Math.round(firstVp.width * s)}px`;
      ph.style.height = `${Math.round(firstVp.height * s)}px`;
    });
  }
  applyPlaceholderSizes();

  // Track which pages are currently rendered so we can clear far-away
  // canvases on scroll/zoom. Also track the active pdf.js RenderTask
  // for each page so eviction during a fast scroll can cancel the
  // still-in-flight render instead of letting it finish into a canvas
  // we're about to throw away.
  const renderedNums = new Set();
  const renderTasks = new Map();
  // Tighter keep-window on small viewports — phones have far less GPU
  // canvas memory budget, and a 200-page PDF at ±3 = 7 canvases × full
  // viewport at DPR=3 can push memory pressure into Safari's "this
  // tab uses too much memory" reload.
  const KEEP_RADIUS = (window.innerWidth < 600 || window.innerHeight < 700) ? 2 : 3;
  async function renderPage(num) {
    if (renderedNums.has(num)) return;
    const ph = placeholders[num - 1];
    if (!ph) return;
    renderedNums.add(num);
    try {
      const page = await pdf.getPage(num);
      const s = baseScale * zoom;
      const vp = page.getViewport({ scale: s * dpr });
      const canvas = document.createElement("canvas");
      canvas.width = vp.width;
      canvas.height = vp.height;
      canvas.style.width = `${vp.width / dpr}px`;
      canvas.style.height = `${vp.height / dpr}px`;
      const ctx = canvas.getContext("2d");
      const task = page.render({ canvasContext: ctx, viewport: vp });
      renderTasks.set(num, task);
      await task.promise;
      if (ph.isConnected) {
        ph.innerHTML = "";
        ph.appendChild(canvas);
      }
    } catch (err) {
      renderedNums.delete(num);
      // pdf.js throws RenderingCancelledException when we cancel a task
      // mid-flight (see clearPage). That's expected, not an error.
      if (err && err.name !== "RenderingCancelledException") {
        // swallow other errors — the page will be re-attempted on the
        // next IntersectionObserver entry if still visible
      }
    } finally {
      renderTasks.delete(num);
    }
  }
  function clearPage(num) {
    const task = renderTasks.get(num);
    if (task) {
      try { task.cancel(); } catch (_) { /* already done */ }
      renderTasks.delete(num);
    }
    const ph = placeholders[num - 1];
    if (ph) {
      // Explicitly zero the canvas before detaching. Removing the node
      // alone leaves the backing store alive until GC; setting dims to
      // 0 forces the browser to drop it immediately, which matters on
      // mobile where the GPU canvas budget is small and scrolling
      // through a 700-page PDF would otherwise accumulate hidden memory.
      const c = ph.querySelector("canvas");
      if (c) { c.width = 0; c.height = 0; }
      ph.innerHTML = "";
    }
    renderedNums.delete(num);
  }
  function evictFarPages() {
    const keep = new Set();
    for (let d = -KEEP_RADIUS; d <= KEEP_RADIUS; d++) keep.add(mostVisiblePage + d);
    [...renderedNums].forEach((n) => { if (!keep.has(n)) clearPage(n); });
  }

  // IntersectionObserver: render visible, mark most-visible for the
  // page indicator + note button.
  const observer = new IntersectionObserver((entries) => {
    let best = mostVisiblePage;
    let bestArea = 0;
    entries.forEach((entry) => {
      const num = parseInt(entry.target.dataset.pageNum, 10);
      if (entry.isIntersecting) {
        renderPage(num);
        if (entry.intersectionRect.height > bestArea) {
          bestArea = entry.intersectionRect.height;
          best = num;
        }
      }
    });
    if (bestArea > 0 && best !== mostVisiblePage) {
      mostVisiblePage = best;
      if (document.activeElement !== pageInput) {
        pageInput.value = String(best);
      }
      evictFarPages();
    }
  }, { root: scrollEl, rootMargin: "100% 0px" });
  placeholders.forEach((ph) => observer.observe(ph));

  // Shared re-layout path: clear current canvases, resize placeholders,
  // and nudge the observer so visible ones get re-rendered at the new
  // scale. Used by zoom AND by the resize / fullscreenchange handlers
  // below — both have the same job, just different triggers.
  function relayoutAtCurrentScale() {
    [...renderedNums].forEach(clearPage);
    applyPlaceholderSizes();
    observer.disconnect();
    placeholders.forEach((ph) => observer.observe(ph));
  }

  function setZoom(z) {
    z = Math.min(Math.max(z, 0.25), 5);
    if (Math.abs(z - zoom) < 0.001) return;
    zoom = z;
    zoomDisp.textContent = `${Math.round(zoom * 100)}%`;
    relayoutAtCurrentScale();
  }

  // Re-fit when the viewport changes — fullscreen settling, window
  // resize, orientation change. We don't reset zoom (that's user state)
  // but the fit-to-width base does need to recompute against the new
  // pagesEl width.
  function refitToViewport() {
    const next = fitBaseScale();
    if (Math.abs(next - baseScale) < 0.001) return;
    baseScale = next;
    relayoutAtCurrentScale();
  }
  let resizeTimer = null;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(refitToViewport, 120);
  }
  window.addEventListener("resize", onResize);
  // Initial refit after one frame — covers the case where the native
  // fullscreen request resolves while we were awaiting pdf.getPage(1).
  requestAnimationFrame(refitToViewport);
  overlay.querySelector("[data-pdf-fs-zoom-in]").addEventListener("click", () => setZoom(zoom * 1.2));
  overlay.querySelector("[data-pdf-fs-zoom-out]").addEventListener("click", () => setZoom(zoom * 0.85));
  // Ctrl/Cmd + scroll = zoom (matches PDF viewer convention).
  scrollEl.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setZoom(zoom * (e.deltaY < 0 ? 1.1 : 0.9));
  }, { passive: false });

  // Page input — jump to page on Enter / change.
  function jumpTo(n) {
    n = Math.max(1, Math.min(pdf.numPages, n | 0));
    placeholders[n - 1]?.scrollIntoView({ block: "start", behavior: "smooth" });
  }
  pageInput.addEventListener("change", () => jumpTo(Number(pageInput.value)));
  pageInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); jumpTo(Number(pageInput.value)); pageInput.blur(); }
  });

  // Floating note button — same prompt as the paginated FAB, but uses
  // whichever page the user is currently scrolled to.
  if (!isGuest && typeof triggerPageNote === "function") {
    const noteBtn = document.createElement("button");
    noteBtn.type = "button";
    noteBtn.className = "pdf-fs-note-fab";
    noteBtn.setAttribute("aria-label", "Add a note for this page");
    noteBtn.title = "Add a note for this page";
    noteBtn.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
    noteBtn.addEventListener("click", () => triggerPageNote(mostVisiblePage));
    overlay.appendChild(noteBtn);
  }

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    observer.disconnect();
    // Exit browser fullscreen if we entered it ourselves. Wrapped in try
    // because exitFullscreen() rejects if we're already out (e.g., user
    // hit Esc, which fired fullscreenchange before this handler).
    if (usingBrowserFullscreen && document.fullscreenElement === overlay) {
      try { document.exitFullscreen(); } catch (_) { /* already out */ }
    }
    overlay.remove();
    document.body.classList.remove("pdf-fs-active");
    document.removeEventListener("keydown", onKey);
    document.removeEventListener("fullscreenchange", onFsChange);
    window.removeEventListener("resize", onResize);
    clearTimeout(resizeTimer);
    if (typeof onClose === "function") onClose(mostVisiblePage);
  }
  function onKey(e) {
    if (e.key === "Escape") close();
  }
  // Two distinct cases on fullscreenchange:
  //   - entered: viewport just expanded, refit so pages don't render
  //     wider than the now-larger pagesEl.
  //   - exited (and we were the ones using fullscreen): close the
  //     overlay so the user doesn't get stranded inside it with normal
  //     browser chrome layered on top.
  function onFsChange() {
    if (document.fullscreenElement === overlay) {
      requestAnimationFrame(refitToViewport);
      return;
    }
    if (usingBrowserFullscreen && !document.fullscreenElement && !closed) {
      close();
    }
  }
  document.addEventListener("keydown", onKey);
  document.addEventListener("fullscreenchange", onFsChange);
  overlay.querySelector("[data-pdf-fs-close]").addEventListener("click", close);

  // Scroll to the user's current paginated-reader page.
  requestAnimationFrame(() => placeholders[startPage - 1]?.scrollIntoView({ block: "start" }));
}
