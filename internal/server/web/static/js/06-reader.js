// ---------- Reader ----------
const PROGRESS_QUEUE_KEY = "moco-progress-queue";

// Keeps only the newest entry per user and book, so the queue cannot grow past one per book.
function queueProgressEntry(queue, key, entry) {
  const current = queue[key];
  if (current && current.clientUpdatedAt > entry.clientUpdatedAt) return queue;
  return { ...queue, [key]: entry };
}

// Opens at a local unsaved position when there is one, offering the stored one if it is newer.
function pickOpeningProgress(stored, pending) {
  if (!pending) return { progress: stored || null, offer: null };
  if (!stored || pending.clientUpdatedAt > stored.clientUpdatedAt) return { progress: pending, offer: null };
  if (pending.locator === stored.locator) return { progress: stored, offer: null };
  return { progress: pending, offer: stored };
}

function readProgressQueue() {
  try { return JSON.parse(localStorage.getItem(PROGRESS_QUEUE_KEY) || "{}") || {}; } catch (_) { return {}; }
}

function writeProgressQueue(queue) {
  try { localStorage.setItem(PROGRESS_QUEUE_KEY, JSON.stringify(queue)); } catch (_) {}
}

// Only these answers mean the save itself is bad; anything else is retried later.
const PROGRESS_DROP_STATUSES = [400, 404, 413];

function createProgressSync({ bookID, userID, progressStatus, jumpTo }) {
  const keyPrefix = `${userID}:`;
  const ownKey = keyPrefix + bookID;
  // Set when the server was unreachable at open: saves keep the age of the opening position instead of now.
  let baseTime = null;
  // Newest stored time this tab has seen, on the server clock.
  let knownTime = 0;
  let lastPosition = null;
  let offer = null;
  let offerNode = null;
  let offerFrom = null;
  let offerShownAt = 0;
  let lastInputAt = 0;
  let lastStamp = 0;
  let ownStoredTime = null;
  let flushing = false;
  let flushAgain = false;

  ["pointerdown", "keydown", "wheel", "touchstart"].forEach((type) => {
    document.addEventListener(type, () => { lastInputAt = Date.now(); }, { capture: true, passive: true });
  });

  function setLabel(percent, state) {
    if (!progressStatus) return;
    const suffix = state === "signin" ? " · sign in to save" : state === "pending" ? " · not saved yet" : "";
    progressStatus.textContent = `${Math.round(percent)}% read${suffix}`;
  }

  function queue(entry) {
    writeProgressQueue(queueProgressEntry(readProgressQueue(), ownKey, entry));
  }

  function closeOffer() {
    offer = null;
    offerFrom = null;
    offerNode?.remove();
    offerNode = null;
  }

  function showOffer(stored, local) {
    if (offer && offer.clientUpdatedAt >= stored.clientUpdatedAt) return;
    closeOffer();
    offer = stored;
    offerFrom = local;
    offerShownAt = Date.now();
    const stack = ensureToastStack();
    const node = document.createElement("div");
    node.className = "toast is-update";
    node.setAttribute("role", "status");
    const text = document.createElement("span");
    text.textContent = `Continue from ${Math.round(stored.progressPercent)}%?`;
    node.appendChild(text);
    const continueBtn = document.createElement("button");
    continueBtn.type = "button";
    continueBtn.className = "toast-action is-primary";
    continueBtn.textContent = "Continue";
    continueBtn.addEventListener("click", () => {
      const target = offer;
      closeOffer();
      baseTime = null;
      const queued = readProgressQueue();
      delete queued[ownKey];
      writeProgressQueue(queued);
      setLabel(target.progressPercent, null);
      jumpTo(target.locator);
    });
    node.appendChild(continueBtn);
    const stayBtn = document.createElement("button");
    stayBtn.type = "button";
    stayBtn.className = "toast-action";
    stayBtn.textContent = "Stay here";
    stayBtn.addEventListener("click", () => {
      const position = lastPosition || offerFrom;
      closeOffer();
      baseTime = null;
      if (position) save(position.locator, position.progressPercent);
    });
    node.appendChild(stayBtn);
    stack.appendChild(node);
    offerNode = node;
  }

  function handleStored(sent, payload) {
    const stored = payload.progress;
    if (!stored) return;
    knownTime = Math.max(knownTime, stored.clientUpdatedAt || 0);
    if (payload.applied || stored.locator === sent.locator) {
      baseTime = null;
      if (payload.applied) ownStoredTime = stored.clientUpdatedAt;
      setLabel(stored.progressPercent, null);
      return;
    }
    if (stored.clientUpdatedAt === ownStoredTime) {
      // Beaten only by this tab's previous save, so resend with a fresh time.
      lastStamp = Math.max(Date.now(), lastStamp + 1);
      queue({ ...sent, clientUpdatedAt: lastStamp });
      flushAgain = true;
      return;
    }
    // Kept until the reader picks a position, so nothing read is lost if the tab closes first.
    queue(sent);
    setLabel(sent.progressPercent, "pending");
    showOffer(stored, sent);
  }

  async function flush() {
    if (flushing) { flushAgain = true; return; }
    flushing = true;
    try {
      for (const [key, entry] of Object.entries(readProgressQueue())) {
        if (!key.startsWith(keyPrefix)) continue;
        if (key === ownKey && offer) continue;
        let response;
        try {
          response = await fetch(`/api/v1/books/${encodeURIComponent(entry.bookID)}/progress`, {
            method: "PUT",
            credentials: "same-origin",
            headers: { Accept: "application/json", "Content-Type": "application/json", ...csrfHeaders("PUT", {}) },
            body: JSON.stringify({ ...entry, sentAt: Date.now() }),
          });
        } catch (_) {
          if (key === ownKey) setLabel(entry.progressPercent, "pending");
          continue;
        }
        const drop = response.ok || PROGRESS_DROP_STATUSES.includes(response.status);
        if (!drop) {
          if (key === ownKey) setLabel(entry.progressPercent, response.status === 401 ? "signin" : "pending");
          continue;
        }
        const latest = readProgressQueue();
        if (latest[key] && latest[key].clientUpdatedAt === entry.clientUpdatedAt && latest[key].locator === entry.locator) {
          delete latest[key];
          writeProgressQueue(latest);
        }
        if (key === ownKey && response.ok) handleStored(entry, await response.json().catch(() => ({})));
      }
    } finally {
      flushing = false;
      if (flushAgain) { flushAgain = false; flush(); }
    }
  }

  async function save(locator, progressPercent) {
    if (offer) {
      // A move the reader made after the offer appeared means they chose to stay.
      const turned = locator !== offerFrom?.locator && lastInputAt > offerShownAt;
      if (!turned) {
        lastPosition = { bookID, locator, progressPercent, clientUpdatedAt: offerFrom?.clientUpdatedAt ?? 0 };
        queue(lastPosition);
        setLabel(progressPercent, "pending");
        return;
      }
      closeOffer();
      baseTime = null;
    }
    // Strictly increasing, so two saves in one millisecond do not tie and reject the second.
    if (baseTime === null) lastStamp = Math.max(Date.now(), lastStamp + 1);
    lastPosition = { bookID, locator, progressPercent, clientUpdatedAt: baseTime ?? lastStamp };
    queue(lastPosition);
    await flush();
  }

  async function load() {
    const pending = readProgressQueue()[ownKey] || null;
    let stored;
    try {
      stored = (await requestJSON(`/api/v1/books/${bookID}/progress`)).progress;
    } catch (_) {
      baseTime = pending ? pending.clientUpdatedAt : 0;
      return { progress: pending };
    }
    knownTime = stored?.clientUpdatedAt || 0;
    const opening = pickOpeningProgress(stored, pending);
    if (opening.offer) showOffer(opening.offer, pending);
    else if (pending) flush();
    return { progress: opening.progress };
  }

  async function checkServer() {
    await flush();
    try {
      const stored = (await requestJSON(`/api/v1/books/${bookID}/progress`)).progress;
      if (stored && stored.clientUpdatedAt > knownTime && stored.locator !== lastPosition?.locator) showOffer(stored, lastPosition);
    } catch (_) {}
  }

  window.addEventListener("online", () => { flush(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkServer();
    else flush();
  });

  return { save, load };
}

// Adds a Copy button to each fenced code block and re-runs Prism if it's loaded.
// Idempotent — calling it twice on the same root won't double-attach.
function enrichCodeBlocks(root) {
  if (!root) return;
  root.querySelectorAll("pre > code").forEach((code) => {
    const pre = code.parentElement;
    if (!pre || pre.dataset.enriched === "1") return;
    pre.dataset.enriched = "1";

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "code-copy";
    copy.textContent = "Copy";
    copy.setAttribute("aria-label", "Copy code to clipboard");
    copy.addEventListener("click", async () => {
      const text = code.innerText;
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = "Copied";
        copy.classList.add("is-copied");
      } catch (_) {
        copy.textContent = "Press ⌘C";
      }
      setTimeout(() => {
        copy.textContent = "Copy";
        copy.classList.remove("is-copied");
      }, 1600);
    });
    pre.appendChild(copy);
  });

  // Trigger Prism if its bundle has loaded; otherwise wait briefly.
  const tryHighlight = () => {
    if (window.Prism && typeof window.Prism.highlightAllUnder === "function") {
      window.Prism.highlightAllUnder(root);
      return true;
    }
    return false;
  };
  if (!tryHighlight()) {
    let attempts = 0;
    const interval = setInterval(() => {
      attempts += 1;
      if (tryHighlight() || attempts > 40) clearInterval(interval);
    }, 100);
  }
}

function buildHighlightCard(item) {
  const card = document.createElement("article");
  card.className = "note-card";
  card.setAttribute("data-highlight-id", item.id);

  const tag = document.createElement("span");
  tag.className = "note-tag amber";
  tag.textContent = item.color || "amber";

  const text = document.createElement("p");
  text.textContent = item.selectedText || "";

  const actions = document.createElement("div");
  actions.className = "book-panel-actions";

  const jump = document.createElement("a");
  jump.className = "text-link";
  jump.href = "#" + encodeURIComponent(item.locator || "");
  jump.textContent = "Jump to passage";

  const del = document.createElement("button");
  del.type = "button";
  del.className = "text-link destructive";
  del.setAttribute("data-delete-highlight", item.id);
  del.textContent = "Delete";

  actions.appendChild(jump);
  actions.appendChild(del);
  card.appendChild(tag);
  card.appendChild(text);
  card.appendChild(actions);

  attachHighlightDelete(del);
  return card;
}

const readerRoot = document.querySelector("[data-reader]");
if (readerRoot) {
  const bookID = readerRoot.getAttribute("data-book-id");
  const readerKind = readerRoot.getAttribute("data-reader-kind");
  const fileURL = readerRoot.getAttribute("data-file-url");
  const isGuest = readerRoot.getAttribute("data-guest") === "1";

  function guestBlock(action) {
    toast(`Sign in to ${action}.`, "error");
    setTimeout(() => { window.location.href = "/login"; }, 1200);
  }

  // Quietly let guests know that progress / highlights / bookmarks need an
  // account — replaces the always-on banner that used to take a chunk of
  // vertical space at the top of the reader. Auto-dismisses; the per-action
  // guestBlock() toasts above still fire if they try to use those features.
  // Shown on every guest visit (guests have no persistent identity, so we
  // can't reliably track "already seen this"). The tap-anywhere first-run
  // hint below is suppressed for guests to keep the toast stack tidy — the
  // guest hint already implies the controls are reachable.
  if (isGuest) {
    setTimeout(() => {
      toast("Reading as guest — sign in to save progress, highlights, and bookmarks.", "info");
    }, 600);
  }

  // Shared bookmark state — each reader-kind block updates these on every
  // page/scroll/relocate event so the "Bookmark current page" button always
  // captures wherever the reader currently is. jumpToLocator is set by each
  // reader so the bookmarks list can navigate cross-format.
  let latestLocator = "";
  let latestLabel = "";
  let jumpToLocator = null;
  function setReaderPosition(locator, label) {
    if (locator) latestLocator = locator;
    if (label) latestLabel = label;
  }
  const progressStatus = document.querySelector("[data-progress-status]");
  const highlightsList = document.querySelector("[data-highlights-list]");
  const progressSync = isGuest
    ? null // guests don't have an account to save progress to
    : createProgressSync({
      bookID,
      userID: readerRoot.getAttribute("data-user-id") || "",
      progressStatus,
      jumpTo: (locator) => { if (typeof jumpToLocator === "function") jumpToLocator(locator); },
    });
  const saveProgress = progressSync ? progressSync.save : async () => {};
  const loadProgress = progressSync ? progressSync.load : async () => ({ progress: null });
  const currentHighlights = (() => {
    const raw = document.getElementById("reader-highlights-data")?.textContent?.trim();
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      // Server emits literal `null` for books with no highlights yet —
      // JSON.parse turns that into null, not []. Coerce so every later
      // .forEach / .findIndex on currentHighlights stays safe.
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  })();

  function ensureHighlightListState() {
    if (!highlightsList) return;
    const cards = highlightsList.querySelectorAll(".note-card");
    if (cards.length > 0) return;
    const card = document.createElement("article");
    card.className = "note-card";
    card.innerHTML = "<p>No highlights yet.</p>";
    highlightsList.appendChild(card);
  }

  function clearEmptyHighlightState() {
    const emptyCard = Array.from(highlightsList?.querySelectorAll(".note-card") || []).find((card) => {
      return card.querySelector("[data-delete-highlight]") === null && /No highlights yet\./i.test(card.textContent || "");
    });
    emptyCard?.remove();
  }

  function unwrapMark(mark) {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }

  function sectionScope(locator, readerContent) {
    return readerContent.querySelector(`[data-section="${CSS.escape(locator)}"]`) || readerContent;
  }

  function highlightNode(scope, item) {
    const query = String(item.selectedText || "").trim();
    if (!query) return false;
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest("pre, code, mark, script, style")) return NodeFilter.FILTER_REJECT;
        if (!node.nodeValue || !node.nodeValue.includes(query)) return NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    while (walker.nextNode()) {
      const node = walker.currentNode;
      const value = node.nodeValue || "";
      const start = value.indexOf(query);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + query.length);
      const mark = document.createElement("mark");
      mark.className = `saved-highlight saved-highlight-${item.color || "amber"}`;
      mark.setAttribute("data-rendered-highlight", item.id);
      try {
        range.surroundContents(mark);
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  function renderMarkdownHighlights(readerContent) {
    if (!readerContent) return;
    readerContent.querySelectorAll("[data-rendered-highlight]").forEach(unwrapMark);
    currentHighlights.forEach((item) => {
      const scope = sectionScope(item.locator || "start", readerContent);
      highlightNode(scope, item);
    });
  }

  function removeHighlight(id) {
    const idx = currentHighlights.findIndex((item) => item.id === id);
    if (idx >= 0) currentHighlights.splice(idx, 1);
    const readerContent = document.getElementById("reader-content");
    if (readerKind === "md" && readerContent) renderMarkdownHighlights(readerContent);
  }

  window.__mocoReaderState = { removeHighlight, ensureHighlightListState };

  // ----- Sidebar panels -----
  let overlay = document.querySelector(".reader-overlay");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.className = "reader-overlay";
    document.body.appendChild(overlay);
    overlay.addEventListener("click", closeAllPanels);
  }

  function closeAllPanels() {
    document.querySelectorAll("[data-reader-panel]").forEach((p) => p.classList.remove("is-open"));
    overlay.classList.remove("is-open");
  }

  function openPanel(target) {
    document.querySelectorAll("[data-reader-panel]").forEach((panel) => {
      const matches = panel.getAttribute("data-reader-panel") === target;
      const wasOpen = panel.classList.contains("is-open");
      panel.classList.toggle("is-open", matches ? !wasOpen : false);
    });
    const anyOpen = document.querySelector("[data-reader-panel].is-open");
    overlay.classList.toggle("is-open", !!anyOpen);
  }

  document.querySelectorAll("[data-reader-toggle]").forEach((button) => {
    button.addEventListener("click", () => openPanel(button.getAttribute("data-reader-toggle")));
  });

  // Inject close buttons into each panel for mobile/tablet
  document.querySelectorAll("[data-reader-panel]").forEach((panel) => {
    if (panel.querySelector(".reader-sidebar-close")) return;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "reader-sidebar-close";
    close.setAttribute("aria-label", "Close panel");
    close.textContent = "×";
    close.addEventListener("click", closeAllPanels);
    panel.appendChild(close);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      const anyOpen = document.querySelector("[data-reader-panel].is-open");
      if (anyOpen) closeAllPanels();
    }
  });

  // ----- Immersive mode -----
  const readerApp = readerRoot;
  let immersiveTimer = null;
  const IMMERSIVE_DELAY = 2800;

  function panelOrModalOpen() {
    return !!document.querySelector("[data-reader-panel].is-open")
      || !!document.querySelector("[data-modal-root].is-open");
  }
  // Body-level class so CSS can hide floating page controls (the bottom
  // page-jumper pill, side-arrow buttons) while a side panel or modal is
  // open — they sit at higher z-index than the panel and would otherwise
  // overlap its content.
  function syncPanelOpenClass() {
    document.body.classList.toggle("reader-panel-open", panelOrModalOpen());
  }
  function hasSelection() {
    const sel = window.getSelection();
    return !!(sel && sel.toString().trim());
  }
  const floatingClose = document.querySelector(".reader-floating-close");
  function syncFloatingClose() {
    if (!floatingClose) return;
    floatingClose.classList.toggle("is-visible", readerApp.classList.contains("is-immersive"));
  }
  // Defensive close-button navigation. The bare <a href> alone wasn't
  // firing reliably on iOS Safari for this fixed-position anchor (no
  // single smoking-gun handler — most likely a synthesized-click race
  // when the user taps right after immersive-mode appears the button).
  // We bind both `pointerup` (fires directly from touch, bypasses the
  // synthesized-click pipeline) and `click` (covers desktop / browsers
  // that dispatch click cleanly). location.assign() is the canonical
  // navigation API; setting .href is equivalent but assign() is harder
  // to confuse with property accessors.
  let closeNavigating = false;
  function navigateClose() {
    if (closeNavigating) return;
    closeNavigating = true;
    const href = floatingClose.getAttribute("href") || "/app";
    window.location.assign(href);
  }
  floatingClose?.addEventListener("pointerup", (event) => {
    event.preventDefault();
    event.stopPropagation();
    navigateClose();
  });
  floatingClose?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    navigateClose();
  });
  function clearImmersiveTimer() {
    if (immersiveTimer) { clearTimeout(immersiveTimer); immersiveTimer = null; }
  }
  function scheduleHide(delay = IMMERSIVE_DELAY) {
    clearImmersiveTimer();
    immersiveTimer = setTimeout(() => {
      if (panelOrModalOpen() || hasSelection()) return;
      readerApp.classList.add("is-immersive");
      syncFloatingClose();
    }, delay);
  }
  function showChrome({ keepShown = false } = {}) {
    readerApp.classList.remove("is-immersive");
    syncFloatingClose();
    if (keepShown) clearImmersiveTimer();
    else scheduleHide();
  }
  function toggleImmersive() {
    if (readerApp.classList.contains("is-immersive")) {
      showChrome();
    } else {
      clearImmersiveTimer();
      readerApp.classList.add("is-immersive");
      syncFloatingClose();
    }
  }
  syncFloatingClose();

  // Tap on the reading area toggles chrome (skip interactive elements / sidebar / overlay)
  readerRoot.addEventListener("click", (event) => {
    if (event.target.closest("button, a, input, textarea, select, .reader-sidebar, .reader-overlay, [data-modal-root]")) return;
    if (hasSelection()) return;
    toggleImmersive();
  });

  // Mouse near the top of the screen reveals chrome
  document.addEventListener("mousemove", (event) => {
    if (event.clientY < 80) showChrome();
  }, { passive: true });

  // Selection forces chrome on (so the Save Highlight button is reachable)
  document.addEventListener("selectionchange", () => {
    if (hasSelection()) showChrome({ keepShown: true });
  });

  // Opening a panel keeps chrome visible; closing it re-arms the timer
  const panelObserver = new MutationObserver(() => {
    syncPanelOpenClass();
    if (panelOrModalOpen()) showChrome({ keepShown: true });
    else scheduleHide();
  });
  document.querySelectorAll("[data-reader-panel]").forEach((panel) => {
    panelObserver.observe(panel, { attributes: true, attributeFilter: ["class"] });
  });
  syncPanelOpenClass();

  // Show chrome long enough on load that the topbar (Contents, Highlights,
  // Bookmarks, Aa settings) actually registers — 3s was too short and
  // testers reported the reader feels bare because they missed the menu
  // sliding away before they noticed it. 6s + a clearer toast hint gives
  // first-time readers a real chance to learn where the controls live.
  scheduleHide(6000);
  if (!isGuest && !localStorage.getItem("moco-reader-hint-seen")) {
    setTimeout(() => {
      toast("Menu hides automatically — tap the page to bring it back.", "info");
      localStorage.setItem("moco-reader-hint-seen", "1");
    }, 800);
  }

  // ----- Swipe-to-page-turn (EPUB / PDF only) -----
  if (readerKind === "epub" || readerKind === "pdf") {
    let touchStartX = 0, touchStartY = 0, touchStartT = 0;
    const SWIPE_MIN = 50;
    const VERTICAL_TOLERANCE = 60;
    const TIME_LIMIT = 600;

    readerRoot.addEventListener("touchstart", (event) => {
      if (event.target.closest("button, a, input, textarea, select, .reader-sidebar, [data-modal-root]")) return;
      const t = event.touches[0];
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      touchStartT = Date.now();
    }, { passive: true });

    readerRoot.addEventListener("touchend", (event) => {
      if (Date.now() - touchStartT > TIME_LIMIT) return;
      const t = event.changedTouches[0];
      const dx = t.clientX - touchStartX;
      const dy = Math.abs(t.clientY - touchStartY);
      if (Math.abs(dx) < SWIPE_MIN || dy > VERTICAL_TOLERANCE) return;
      const prevSel = readerKind === "epub" ? "[data-epub-prev]" : "[data-pdf-prev]";
      const nextSel = readerKind === "epub" ? "[data-epub-next]" : "[data-pdf-next]";
      if (dx > 0) document.querySelector(prevSel)?.click();
      else document.querySelector(nextSel)?.click();
    }, { passive: true });
  }

  // ----- Reading settings (font size + theme + family + line height) -----
  const readerUserID = readerRoot.getAttribute("data-user-id") || "";
  const LEGACY_SETTINGS_KEY = "moco-reader-settings";
  const SETTINGS_KEY = isGuest ? LEGACY_SETTINGS_KEY : `${LEGACY_SETTINGS_KEY}:${readerUserID}`;
  const FONT_FAMILIES = {
    serif:    '"Cormorant Garamond", Georgia, serif',
    sans:     '"Manrope", system-ui, -apple-system, "Segoe UI", sans-serif',
    original: "",
  };
  const LINE_HEIGHTS = { compact: 0.88, normal: 1, spacious: 1.18 };
  const defaultSettings = {
    fontScale: 1,
    theme: "system",
    fontFamily: "serif",
    lineHeight: "normal",
    // EPUB page layout: "auto" = two-up on wide screens, "single" = one page always.
    spread: "auto",
  };
  const settings = { ...defaultSettings, ...safeJSON(localStorage.getItem(SETTINGS_KEY) ?? localStorage.getItem(LEGACY_SETTINGS_KEY)) };

  function safeJSON(raw) { try { return raw ? JSON.parse(raw) : {}; } catch (_) { return {}; } }

  // Re-applied to the EPUB iframe theme below; defined so applySettings can call it.
  let applyEpubTheme = () => {};
  let applyPdfSpread = () => {};
  // Re-applied to the EPUB rendition spread mode below.
  let applyEpubSpread = () => {};

  function applySettings() {
    document.documentElement.style.setProperty("--reader-font-scale", String(settings.fontScale));

    const lineScale = LINE_HEIGHTS[settings.lineHeight] ?? 1;
    document.documentElement.style.setProperty("--reader-line-scale", String(lineScale));

    const family = FONT_FAMILIES[settings.fontFamily];
    document.documentElement.style.setProperty(
      "--reader-font",
      family && family.length > 0 ? family : "inherit"
    );

    if (settings.theme === "system") {
      document.body.removeAttribute("data-reader-theme");
    } else {
      document.body.setAttribute("data-reader-theme", settings.theme);
    }

    const display = document.querySelector("[data-font-scale-display]");
    if (display) display.textContent = `${Math.round(settings.fontScale * 100)}%`;

    document.querySelectorAll(".theme-swatch").forEach((btn) => {
      const on = btn.dataset.theme === settings.theme;
      btn.setAttribute("aria-pressed", String(on));
      btn.setAttribute("aria-checked", String(on));
    });
    document.querySelectorAll(".font-swatch").forEach((btn) => {
      const on = btn.dataset.fontFamily === settings.fontFamily;
      btn.setAttribute("aria-pressed", String(on));
      btn.setAttribute("aria-checked", String(on));
    });
    document.querySelectorAll(".line-swatch").forEach((btn) => {
      const on = btn.dataset.lineHeight === settings.lineHeight;
      btn.setAttribute("aria-pressed", String(on));
      btn.setAttribute("aria-checked", String(on));
    });
    document.querySelectorAll(".spread-swatch").forEach((btn) => {
      const on = btn.dataset.spread === settings.spread;
      btn.setAttribute("aria-pressed", String(on));
      btn.setAttribute("aria-checked", String(on));
    });

    const range = document.querySelector("[data-font-scale]");
    if (range) range.value = String(settings.fontScale);

    // Push changes into the EPUB iframe / PDF canvas (each is a no-op for
    // the readers that aren't currently active).
    applyEpubTheme();
    applyEpubSpread();
    applyPdfSpread();
  }
  const SETTINGS_UPDATED_KEY = `${SETTINGS_KEY}-updated-at`;
  let settingsPushTimer = null;
  function adoptAccountSettings(data) {
    for (const key of Object.keys(defaultSettings)) {
      if (key in data.settings) settings[key] = data.settings[key];
    }
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    localStorage.setItem(SETTINGS_UPDATED_KEY, String(data.updatedAt));
    applySettings();
  }
  function pushSettings(updatedAt) {
    if (isGuest) return;
    clearTimeout(settingsPushTimer);
    settingsPushTimer = setTimeout(() => {
      requestJSON("/api/v1/me/reader-settings", {
        method: "PUT",
        body: JSON.stringify({ settings, updatedAt, sentAt: Date.now() }),
      }).then((data) => {
        const unchanged = Number(localStorage.getItem(SETTINGS_UPDATED_KEY)) === updatedAt;
        if (data.settings && unchanged) adoptAccountSettings(data);
      }).catch(() => {});
    }, 800);
  }
  function persistSettings() {
    const updatedAt = Date.now();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    localStorage.setItem(SETTINGS_UPDATED_KEY, String(updatedAt));
    pushSettings(updatedAt);
  }
  applySettings();

  // The local copy is already on screen; the account copy replaces it only when newer.
  if (!isGuest) {
    requestJSON("/api/v1/me/reader-settings").then((data) => {
      const localUpdatedAt = Number(localStorage.getItem(SETTINGS_UPDATED_KEY)) || 0;
      if (data.settings && data.updatedAt > localUpdatedAt) {
        adoptAccountSettings(data);
      } else if (localStorage.getItem(SETTINGS_KEY) && (!data.settings || localUpdatedAt > data.updatedAt)) {
        pushSettings(localUpdatedAt || Date.now());
      }
    }).catch(() => {});
  }

  document.querySelector("[data-font-scale]")?.addEventListener("input", (event) => {
    settings.fontScale = Number(event.target.value);
    applySettings();
    persistSettings();
  });
  document.querySelectorAll(".theme-swatch").forEach((btn) => {
    btn.addEventListener("click", () => {
      settings.theme = btn.dataset.theme;
      applySettings();
      persistSettings();
    });
  });
  document.querySelectorAll(".font-swatch").forEach((btn) => {
    btn.addEventListener("click", () => {
      settings.fontFamily = btn.dataset.fontFamily;
      applySettings();
      persistSettings();
    });
  });
  document.querySelectorAll(".line-swatch").forEach((btn) => {
    btn.addEventListener("click", () => {
      settings.lineHeight = btn.dataset.lineHeight;
      applySettings();
      persistSettings();
    });
  });
  document.querySelectorAll(".spread-swatch").forEach((btn) => {
    btn.addEventListener("click", () => {
      settings.spread = btn.dataset.spread;
      applySettings();
      persistSettings();
    });
  });

  // Hide the EPUB-only settings rows on non-EPUB readers (PDF, Markdown).
  if (readerKind !== "epub") {
    document.querySelectorAll("[data-epub-only]").forEach((el) => { el.style.display = "none"; });
  }

  // Expose the settings + helpers so the EPUB block can build its theme.
  window.__mocoReaderSettings = {
    settings, FONT_FAMILIES, LINE_HEIGHTS,
    registerEpubThemeHook:  (fn) => { applyEpubTheme  = fn; },
    registerEpubSpreadHook: (fn) => { applyEpubSpread = fn; },
    registerPdfSpreadHook:  (fn) => { applyPdfSpread  = fn; },
  };

  // ----- Fullscreen API -----
  // For PDFs the PDF reader installs window.__mocoOpenPdfContinuous below
  // and we route this button to continuous-scroll-in-fullscreen instead of
  // plain browser fullscreen — that's what readers actually want here.
  // EPUB/MD fall through to native fullscreen on documentElement.
  const fullscreenButton = document.querySelector("[data-fullscreen-toggle]");
  if (fullscreenButton) {
    fullscreenButton.addEventListener("click", async () => {
      if (typeof window.__mocoOpenPdfContinuous === "function") {
        closeAllPanels();
        window.__mocoOpenPdfContinuous();
        return;
      }
      try {
        if (document.fullscreenElement) {
          await document.exitFullscreen();
        } else {
          await document.documentElement.requestFullscreen();
        }
      } catch (_) {
        toast("Fullscreen isn't available in this browser.", "error");
      }
    });
    document.addEventListener("fullscreenchange", () => {
      const on = !!document.fullscreenElement;
      fullscreenButton.setAttribute("aria-pressed", String(on));
      fullscreenButton.title = on ? "Exit fullscreen" : "Enter fullscreen";
    });
  }

  const saveHighlight = async (locator, text) => {
    if (!text) {
      toast("Select some text in the reader first.", "error");
      return;
    }
    try {
      const payload = await requestJSON(`/api/v1/books/${bookID}/highlights`, {
        method: "POST",
        body: JSON.stringify({ locator, selectedText: text, color: "amber" }),
      });
      clearEmptyHighlightState();
      highlightsList?.prepend(buildHighlightCard(payload.highlight));
      currentHighlights.unshift(payload.highlight);
      if (readerKind === "md") {
        const readerContent = document.getElementById("reader-content");
        renderMarkdownHighlights(readerContent);
      }
      toast("Highlight saved.", "success");
    } catch (error) {
      toast(error.message || "Could not save highlight.", "error");
    }
  };

  // ----- Markdown reader -----
  if (readerKind === "md") {
    const readerContent = document.getElementById("reader-content");
    renderMarkdownHighlights(readerContent);
    enrichCodeBlocks(readerContent);
    jumpToLocator = (locator) => {
      if (!locator) return;
      if (locator === "start" || locator === "top") {
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      const target = document.getElementById(locator);
      if (target) target.scrollIntoView({ block: "start", behavior: "smooth" });
    };
    let lastProgressLocator = null;
    let activeHeadingId = null;

    const tocLinks = Array.from(document.querySelectorAll(".toc-list a[href^='#']"));
    // Close the Contents panel after the user picks a chapter — without this
    // the panel stays open and covers the page they just navigated to,
    // especially noticeable on phones where the panel is full-width.
    tocLinks.forEach((link) => {
      link.addEventListener("click", () => {
        // Defer so the browser handles the hash navigation first; closing
        // immediately can race with the scroll start in some browsers.
        setTimeout(closeAllPanels, 0);
      });
    });

    function setActiveTOC(id) {
      if (!id || id === activeHeadingId) return;
      activeHeadingId = id;
      tocLinks.forEach((a) => {
        const li = a.closest("li");
        if (!li) return;
        li.classList.toggle("current", a.getAttribute("href") === "#" + id);
      });
    }

    loadProgress().then((data) => {
      const locator = data.progress?.locator;
      if (locator) {
        lastProgressLocator = locator;
        const target = document.getElementById(locator);
        if (target) target.scrollIntoView({ block: "start" });
        showJumpButtonIfRelevant();
      }
    }).catch(() => {});

    let progressTimer = null;
    window.addEventListener("scroll", () => {
      window.clearTimeout(progressTimer);
      progressTimer = window.setTimeout(async () => {
        const headings = [...readerContent.querySelectorAll("h1,h2,h3,h4,h5,h6")];
        let active = headings[0];
        for (const heading of headings) {
          if (heading.getBoundingClientRect().top <= 120) active = heading;
        }
        const scrollHeight = document.documentElement.scrollHeight - window.innerHeight;
        const progressPercent = scrollHeight > 0
          ? Math.max(0, Math.min(100, window.scrollY / scrollHeight * 100))
          : 0;
        if (active) setActiveTOC(active.id);
        const locator = active?.id || "start";
        const label = active ? (active.textContent || "").trim().slice(0, 80) : "Top of book";
        setReaderPosition(locator, label || locator);
        await saveProgress(locator, progressPercent);
        showJumpButtonIfRelevant();
      }, 300);
    }, { passive: true });

    // Selection popover for highlights — same UX as the EPUB reader.
    ensureSelectionPopover();
    let mdPendingSelection = null;

    function locatorFromNode(node) {
      let el = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      if (!(el instanceof Element)) return "start";
      const anchor = el.closest("[id]");
      return anchor?.id || "start";
    }

    // Show the popover only AFTER the user releases the pointer — not on
    // every selectionchange tick. Otherwise the popover jitters during drag
    // and lingers when the selection is dismissed via keyboard / focus.
    function settleMarkdownSelection() {
      const sel = window.getSelection();
      const text = sel ? sel.toString().trim() : "";
      const inReader = !!(text && sel.anchorNode && readerContent.contains(sel.anchorNode));
      if (!inReader || sel.rangeCount === 0) {
        hideSelectionPopover();
        mdPendingSelection = null;
        return;
      }
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      mdPendingSelection = { text, locator: locatorFromNode(sel.anchorNode) };
      showSelectionPopoverNear(rect);
    }

    document.addEventListener("mouseup", () => setTimeout(settleMarkdownSelection, 10));
    document.addEventListener("touchend", () => setTimeout(settleMarkdownSelection, 10), { passive: true });

    // Hard hide whenever the document selection is cleared (catches keyboard
    // deselect, focus changes, page navigation).
    document.addEventListener("selectionchange", () => {
      const sel = window.getSelection();
      if (!sel || !sel.toString().trim()) {
        hideSelectionPopover();
        mdPendingSelection = null;
      }
    });

    attachPopoverHighlight(async () => {
      if (isGuest) {
        hideSelectionPopover();
        guestBlock("save highlights");
        return;
      }
      if (!mdPendingSelection) return;
      const { locator, text } = mdPendingSelection;
      const color = window.__mocoActiveHighlightColor?.() || "amber";
      try {
        const payload = await requestJSON(`/api/v1/books/${bookID}/highlights`, {
          method: "POST",
          body: JSON.stringify({ locator, selectedText: text, color }),
        });
        clearEmptyHighlightState();
        highlightsList?.prepend(buildHighlightCard(payload.highlight));
        currentHighlights.unshift(payload.highlight);
        renderMarkdownHighlights(readerContent);
        toast("Highlighted.", "success");
      } catch (err) {
        toast(err.message || "Could not save highlight.", "error");
      } finally {
        window.getSelection()?.removeAllRanges();
        hideSelectionPopover();
        mdPendingSelection = null;
      }
    });

    // Floating "jump to last position" button
    const jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.className = "jump-to-progress";
    jumpBtn.setAttribute("aria-label", "Jump to last reading position");
    const arrow = document.createElement("span");
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = "↧";
    const label = document.createElement("span");
    label.textContent = "Resume reading";
    jumpBtn.appendChild(arrow);
    jumpBtn.appendChild(label);
    jumpBtn.addEventListener("click", () => {
      if (!lastProgressLocator) return;
      const target = document.getElementById(lastProgressLocator);
      if (target) target.scrollIntoView({ block: "start", behavior: "smooth" });
    });
    document.body.appendChild(jumpBtn);

    function showJumpButtonIfRelevant() {
      if (!lastProgressLocator) return;
      const target = document.getElementById(lastProgressLocator);
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const offscreen = rect.bottom < 0 || rect.top > window.innerHeight;
      jumpBtn.classList.toggle("is-visible", offscreen);
    }
  }

  // ----- EPUB reader -----
  if (readerKind === "epub") {
    const initEpub = async () => {
      // Wait for the epub.js + jszip CDN scripts to land. Both are deferred so
      // they may not be ready the instant app.js starts. Give them ~6 seconds.
      let attempts = 0;
      while ((!window.ePub || !window.JSZip) && attempts < 60) {
        await new Promise((r) => setTimeout(r, 100));
        attempts += 1;
      }
      if (!window.ePub) {
        toast("EPUB reader failed to load. Check your network or any content blocker.", "error");
        const stage = document.getElementById("reader-content");
        if (stage) stage.innerHTML = '<p class="reader-loading">Could not load the EPUB reader.</p>';
        return;
      }

      const tocList = document.querySelector("[data-dynamic-toc]");
      const prev = document.querySelector("[data-epub-prev]");
      const next = document.querySelector("[data-epub-next]");
      const stage = document.getElementById("reader-content");
      const loadingEl = stage?.querySelector("[data-reader-loading]");
      const showLoadingError = (msg) => {
        if (stage) stage.innerHTML = `<p class="reader-loading">${msg}</p>`;
      };
      // Fade out, then remove. Fading first hides the cream-tinted backdrop
      // before the iframe paints, so there's no visual jank as it
      // transitions from "loading…" to first page rendered.
      const removeLoading = () => {
        if (!loadingEl) return;
        loadingEl.classList.add("is-fading");
        setTimeout(() => loadingEl.remove(), 280);
      };

      // Fetch the EPUB ourselves so we can surface network errors and pin a
      // 30s timeout. Letting epub.js do its own fetch can silently hang.
      let buffer;
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 30000);
        const response = await fetch(fileURL, {
          credentials: "same-origin",
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        buffer = await response.arrayBuffer();
      } catch (error) {
        const reason = error.name === "AbortError" ? "Network timed out." : "Could not download the EPUB file.";
        showLoadingError(reason);
        toast(reason, "error");
        console.error("EPUB fetch error:", error);
        return;
      }

      let book, rendition;
      try {
        book = window.ePub(buffer);
      } catch (error) {
        showLoadingError("This EPUB file looks malformed.");
        toast("This EPUB file looks malformed.", "error");
        console.error("EPUB parse error:", error);
        return;
      }

      // Surface metadata-load failures (corrupt zip, missing OPF, etc.)
      book.opened.catch((err) => {
        showLoadingError("Could not open this EPUB file.");
        toast("Could not open this EPUB file.", "error");
        console.error("EPUB open error:", err);
      });

      // The loading overlay is `position: absolute` over the stage so
      // epub.js can still append its iframe without colliding with it.
      // We leave it up until the first `rendered` event fires — that's
      // when the iframe has actually painted a page; before then the
      // user would see only the cream stage background.

      // "single" forces one page even on wide screens; "auto" keeps the
      // two-up spread above minSpreadWidth.
      const initialSpread = (window.__mocoReaderSettings?.settings?.spread === "single") ? "none" : "auto";
      try {
        rendition = book.renderTo("reader-content", {
          width: "100%",
          height: "100%",
          flow: "paginated",          // page-turn layout (no scroll)
          spread: initialSpread,
          minSpreadWidth: 900,         // single-page below ~iPad portrait
          allowScriptedContent: false,
        });
      } catch (error) {
        showLoadingError("Could not initialize EPUB renderer.");
        toast("Could not initialize EPUB reader.", "error");
        console.error("EPUB renderTo error:", error);
        return;
      }

      // Build a theme from the current reader settings and push it into the
      // iframe. Code elements always force monospace so an EPUB that uses bare
      // <p> for shell commands still reads as code rather than serif prose.
      const settingsBag = window.__mocoReaderSettings;
      const buildTheme = () => {
        const s = settingsBag?.settings || {};
        const family = settingsBag?.FONT_FAMILIES?.[s.fontFamily];
        const lineScale = settingsBag?.LINE_HEIGHTS?.[s.lineHeight] ?? 1;
        const useFamily = family && family.length > 0; // "original" → leave EPUB CSS alone

        // Pick text colors per theme so the iframe matches the page chrome.
        let bodyColor = "#46382c", linkColor = "#905f36", headingColor = "#30261d";
        if (s.theme === "paper") { bodyColor = "#3c3225"; headingColor = "#2a241c"; linkColor = "#8a5a30"; }
        if (s.theme === "sepia") { bodyColor = "#5b4830"; headingColor = "#4a3a25"; linkColor = "#a0683a"; }
        if (s.theme === "dark")  { bodyColor = "#e7dcc7"; headingColor = "#f1e6d3"; linkColor = "#e9b27d"; }

        const theme = {
          "html, body": {
            background: "transparent !important",
            margin: "0",
            padding: "0",
            color: bodyColor,
            "min-height": "100%",
            "-webkit-font-smoothing": "antialiased",
          },
          // Reserve ~110px at the bottom so content can't run under the
          // floating reader-page-btn pill (~50px tall + 14px margin + safe
          // area). Without this, the last paragraph of a page sits behind
          // the prev/next buttons on phones.
          "body": { padding: "8px 18px 110px" },
          "p, li, td, blockquote": {
            "line-height": String(1.55 * lineScale),
          },
          "h1, h2, h3, h4, h5, h6": { color: headingColor },
          "img": { "max-width": "100%", "height": "auto" },
          "a": { color: linkColor, "text-decoration": "underline" },
          // Force mono on actual code elements regardless of font family choice
          "pre, code, kbd, samp, tt, var": {
            "font-family": '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace !important',
            "font-size": "0.92em",
          },
          "pre": {
            background: s.theme === "dark" ? "rgba(0,0,0,0.35)" : "rgba(85, 66, 43, 0.06)",
            padding: "12px 14px",
            "border-radius": "8px",
            "overflow-x": "auto",
            "white-space": "pre-wrap",
            "word-break": "break-word",
          },
          "::-webkit-scrollbar": { display: "none" },
        };
        if (useFamily) {
          theme["html, body"]["font-family"] = family;
          theme["h1, h2, h3, h4, h5, h6"]["font-family"] = family;
        }
        return theme;
      };

      const refreshTheme = () => {
        if (!rendition) return;
        try {
          rendition.themes.register("moco", buildTheme());
          rendition.themes.select("moco");
        } catch (_) { /* themes are optional */ }
      };
      refreshTheme();
      // Wire so future setting changes re-paint the iframe.
      settingsBag?.registerEpubThemeHook(refreshTheme);

      // Live spread mode updates: "single" = always one page, "auto" = two-up
      // when the viewport is wider than minSpreadWidth.
      settingsBag?.registerEpubSpreadHook(() => {
        if (!rendition) return;
        const value = (settingsBag.settings.spread === "single") ? "none" : "auto";
        try {
          rendition.spread(value, 900);
        } catch (err) {
          console.warn("EPUB spread update failed:", err);
        }
      });

      // Belt-and-braces: even if the renderer never fires "rendered",
      // make sure the placeholder is gone and we don't show a frozen UI.
      const safety = setTimeout(removeLoading, 6000);
      rendition.on("rendered", () => {
        clearTimeout(safety);
        removeLoading();
      });

      book.loaded.navigation.then((navigation) => {
        tocList.innerHTML = "";
        if (!navigation.toc || navigation.toc.length === 0) {
          const li = document.createElement("li");
          li.innerHTML = '<span style="padding:12px 14px;display:block">No chapters found.</span>';
          tocList.appendChild(li);
          return;
        }
        // Render top-level + nested entries so users can jump to subsections
        // straight from the Contents sidebar.
        const renderItems = (items, depth = 0) => {
          items.forEach((item) => {
            const li = document.createElement("li");
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = item.label.trim();
            if (depth > 0) button.style.paddingLeft = `${14 + depth * 14}px`;
            button.addEventListener("click", () => {
              rendition.display(item.href);
              closeAllPanels();
            });
            li.appendChild(button);
            tocList.appendChild(li);
            if (item.subitems?.length) renderItems(item.subitems, depth + 1);
          });
        };
        renderItems(navigation.toc);
      }).catch(() => {
        tocList.innerHTML = "";
        const li = document.createElement("li");
        li.textContent = "No table of contents.";
        tocList.appendChild(li);
      });

      const epubPageInput = document.querySelector("[data-epub-page-input]");
      const epubPageTotal = document.querySelector("[data-epub-page-total]");
      if (epubPageTotal) epubPageTotal.textContent = "%";
      if (epubPageInput) {
        epubPageInput.min = 0;
        epubPageInput.max = 100;
      }

      let epubLocationsReady = false;
      const epubLocationsReadyPromise = book.locations.generate(1024).then(() => {
        epubLocationsReady = true;
        if (epubPageInput) epubPageInput.disabled = false;
      }).catch(() => {});
      const savedProgressPromise = loadProgress().catch(() => null);

      let userMovedEpub = false;
      let epubNavBusy = false;
      let epubCurrentLocation = null;
      const encodeEpubColumnLocator = (cfi, x) => {
        if (!cfi) return "";
        return `epubcol:${encodeURIComponent(cfi)}:${Math.max(0, Math.round(x || 0))}`;
      };
      const decodeEpubColumnLocator = (locator) => {
        if (!locator || !locator.startsWith("epubcol:")) return null;
        const tail = locator.slice("epubcol:".length);
        const cut = tail.lastIndexOf(":");
        if (cut < 0) return null;
        const cfi = decodeURIComponent(tail.slice(0, cut));
        const x = parseInt(tail.slice(cut + 1), 10);
        if (!cfi || Number.isNaN(x)) return null;
        return { cfi, x: Math.max(0, x) };
      };
      const epubProgressPercent = (loc, columnIndex = 0, maxIndex = 0) => {
        const point = loc?.start;
        if (!point) return 0;
        if (loc?.atStart) return 0;
        if (loc?.atEnd) return 100;
        if (typeof point.location === "number" && point.location >= 0 && point.percentage > 0 && point.percentage < 1) {
          return point.percentage * 100;
        }
        const spineItems = book?.spine?.spineItems || book?.spine?.items || [];
        const spineCount = Math.max(spineItems.length || 1, 1);
        const spineIndex = Math.max(point.index || 0, 0);
        const pageFraction = maxIndex > 0 ? Math.max(0, Math.min(columnIndex, maxIndex)) / (maxIndex + 1) : 0;
        return Math.max(0, Math.min(100, ((spineIndex + pageFraction) / spineCount) * 100));
      };
      const getEpubColumnFrame = () => {
        const iframe = stage?.querySelector("iframe");
        const win = iframe?.contentWindow;
        const doc = iframe?.contentDocument;
        const root = doc?.documentElement;
        if (!win || !root) return null;
        const step = Math.max(root.clientWidth || iframe.clientWidth || 0, 0);
        const max = Math.max((root.scrollWidth || 0) - step, 0);
        return { win, root, step, max, x: win.scrollX || root.scrollLeft || 0 };
      };
      const getEpubColumnMetrics = (frame = getEpubColumnFrame(), loc = epubCurrentLocation || rendition?.currentLocation?.()) => {
        const startPage = loc?.start?.displayed?.page || 1;
        const endPage = loc?.end?.displayed?.page || startPage;
        const totalPages = loc?.start?.displayed?.total || loc?.end?.displayed?.total || 0;
        const pagesPerView = Math.max(1, endPage - startPage + 1);
        const rawMaxIndex = frame?.step > 0 ? Math.ceil((frame.max || 0) / frame.step) : 0;
        const logicalMaxIndex = totalPages > 0 ? Math.max(0, Math.ceil(totalPages / pagesPerView) - 1) : rawMaxIndex;
        const maxIndex = Math.max(0, Math.min(rawMaxIndex, logicalMaxIndex));
        const maxX = frame?.step > 0 ? Math.min(frame.max, maxIndex * frame.step) : 0;
        return { pagesPerView, totalPages, maxIndex, maxX };
      };
      const syncEpubColumnProgress = (targetX = null) => {
        const frame = getEpubColumnFrame();
        const loc = epubCurrentLocation || rendition?.currentLocation?.();
        const start = loc?.start;
        if (!frame || !start) return;
        const x = targetX == null ? frame.x : targetX;
        const metrics = getEpubColumnMetrics(frame, loc);
        const rawColumnIndex = frame.step > 0 ? Math.max(0, Math.ceil((x - 8) / frame.step)) : 0;
        const columnIndex = Math.min(rawColumnIndex, metrics.maxIndex);
        const progressPercent = epubProgressPercent(loc, columnIndex, metrics.maxIndex);
        const locator = encodeEpubColumnLocator(start.cfi, Math.min(x, metrics.maxX)) || start.cfi || "";
        const pct = Math.round(progressPercent);
        if (epubPageInput && document.activeElement !== epubPageInput) {
          epubPageInput.value = String(pct);
        }
        setReaderPosition(locator, `${pct}%`);
        saveProgress(locator, progressPercent);
      };
      const scrollEpubColumn = (direction) => {
        const frame = getEpubColumnFrame();
        if (!frame || frame.step <= 0 || frame.max <= 8) return false;
        const metrics = getEpubColumnMetrics(frame);
        const currentIndex = Math.max(0, Math.min(metrics.maxIndex, Math.ceil((frame.x - 8) / frame.step)));
        const pageIndex = direction === "next"
          ? Math.floor((frame.x + 8) / frame.step) + 1
          : currentIndex - 1;
        if (pageIndex < 0 || pageIndex > metrics.maxIndex) return false;
        const nextX = Math.max(0, Math.min(pageIndex * frame.step, metrics.maxX));
        if (Math.abs(nextX - frame.x) < 8) return false;
        frame.win.scrollTo({ left: nextX, top: 0, behavior: "instant" });
        syncEpubColumnProgress(nextX);
        return true;
      };
      const scrollEpubColumnToEnd = () => {
        const frame = getEpubColumnFrame();
        if (!frame || frame.max <= 8) return;
        const metrics = getEpubColumnMetrics(frame);
        frame.win.scrollTo({ left: metrics.maxX, top: 0, behavior: "instant" });
        syncEpubColumnProgress(metrics.maxX);
      };
      const setEpubNavBusy = (busy) => {
        epubNavBusy = busy;
        if (prev && !prev.dataset.edgeDisabled) prev.disabled = busy;
        if (next && !next.dataset.edgeDisabled) next.disabled = busy;
      };
      const syncEpubEdgeButtons = (location) => {
        if (prev) {
          prev.dataset.edgeDisabled = location?.atStart ? "1" : "";
          prev.disabled = epubNavBusy || !!location?.atStart;
        }
        if (next) {
          next.dataset.edgeDisabled = location?.atEnd ? "1" : "";
          next.disabled = epubNavBusy || !!location?.atEnd;
        }
      };
      const navigateEpub = async (direction) => {
        if (!rendition || epubNavBusy) return;
        const button = direction === "prev" ? prev : next;
        if (button?.dataset.edgeDisabled) return;
        userMovedEpub = true;
        setEpubNavBusy(true);
        let usedColumnScroll = false;
        try {
          if (scrollEpubColumn(direction)) {
            usedColumnScroll = true;
            return;
          }
          const action = direction === "prev" ? rendition.prev() : rendition.next();
          await Promise.resolve(action);
          if (direction === "prev") {
            // epub.js moves to the previous spine item but often lands at
            // that chapter's first column. A reader's "previous page" from
            // a chapter boundary should be the last visible column of the
            // prior chapter, so settle the new iframe and then jump to its
            // horizontal end.
            setTimeout(scrollEpubColumnToEnd, 80);
          }
        } catch (err) {
          console.warn("EPUB navigation failed:", err);
        } finally {
          // epub.js can resolve before the iframe has fully settled at a
          // spine boundary. Give its relocated/rendered handlers a beat so
          // rapid taps/swipes cannot stack conflicting page turns.
          setTimeout(() => setEpubNavBusy(false), 180);
        }
      };

      // EPUBs don't have intrinsic page numbers — epub.js builds "locations"
      // from the spine. We pre-generate them so the user gets a jump-to-page
      // input similar to the PDF reader. ~1024 chars per location is the
      // standard heuristic.
      // Locations are still generated so the chapter-jump dropdown and
      // jump-to-page-number can resolve to a CFI. But the on-screen
      // counter shows a percentage — for PDF-converted EPUBs the location
      // index jumps by 100s when crossing chapter boundaries (the CFI
      // reported by `relocated` rounds to a chapter-start checkpoint),
      // which made next/prev look broken. Percentage advances smoothly.
      await epubLocationsReadyPromise;

      const savedProgress = await savedProgressPromise;
      const savedLocator = savedProgress?.progress?.locator || "";
      const savedColumnLocator = decodeEpubColumnLocator(savedLocator);
      try {
        await rendition.display(savedColumnLocator?.cfi || savedLocator || undefined);
        epubCurrentLocation = rendition.currentLocation?.() || epubCurrentLocation;
        syncEpubEdgeButtons(epubCurrentLocation);
        if (savedColumnLocator && !userMovedEpub) {
          setTimeout(() => {
            const frame = getEpubColumnFrame();
            const metrics = getEpubColumnMetrics(frame);
            const x = Math.max(0, Math.min(savedColumnLocator.x, metrics.maxX));
            frame?.win.scrollTo({ left: x, top: 0, behavior: "instant" });
            syncEpubColumnProgress(x);
          }, 120);
        } else {
          syncEpubColumnProgress(0);
        }
      } catch (err) {
        toast("Could not display the EPUB.", "error");
        console.error("EPUB display error:", err);
      }

      rendition.on("relocated", (location) => {
        epubCurrentLocation = location;
        const locator = location?.start?.cfi || "";
        const progressPercent = epubProgressPercent(location, 0, getEpubColumnMetrics().maxIndex);
        saveProgress(locator, progressPercent);
        syncEpubEdgeButtons(location);
        const pct = Math.round(progressPercent);
        if (epubPageInput && document.activeElement !== epubPageInput) {
          epubPageInput.value = String(pct);
        }
        setReaderPosition(locator, `${pct}%`);
      });
      jumpToLocator = (locator) => {
        if (!locator) return;
        const columnLocator = decodeEpubColumnLocator(locator);
        try {
          if (!columnLocator) {
            rendition.display(locator);
            return;
          }
          Promise.resolve(rendition.display(columnLocator.cfi)).then(() => {
            setTimeout(() => {
              const frame = getEpubColumnFrame();
              const x = Math.max(0, Math.min(columnLocator.x, frame?.max || 0));
              frame?.win.scrollTo({ left: x, top: 0, behavior: "instant" });
              syncEpubColumnProgress(x);
            }, 120);
          });
        } catch (_) {}
      };

      function jumpToEpubPage() {
        if (!epubLocationsReady) return;
        const total = book.locations.length();
        let pct = parseInt(epubPageInput.value, 10);
        if (isNaN(pct) || pct < 0) pct = 0;
        if (pct > 100) pct = 100;
        epubPageInput.value = String(pct);
        const targetLoc = Math.max(0, Math.min(total - 1, Math.floor((pct / 100) * total)));
        const cfi = book.locations.cfiFromLocation(targetLoc);
        if (cfi) rendition.display(cfi);
      }
      epubPageInput?.addEventListener("change", jumpToEpubPage);
      epubPageInput?.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); jumpToEpubPage(); }
      });

      prev?.addEventListener("click", () => { navigateEpub("prev"); });
      next?.addEventListener("click", () => { navigateEpub("next"); });

      document.addEventListener("keydown", (event) => {
        if (event.target.matches("input,textarea,select")) return;
        if (event.key === "ArrowLeft") navigateEpub("prev");
        if (event.key === "ArrowRight") navigateEpub("next");
      });

      // Taps inside the iframe never reach the parent document, so wire the
      // chrome-toggle and swipe-to-page-turn through epub.js's content hooks.
      rendition.hooks.content.register((contents) => {
        const doc = contents.document;
        const win = contents.window;

        // Disable iOS / mobile in-app browser double-tap-to-zoom inside the
        // EPUB iframe. epub.js renders chapter HTML in a separate document,
        // so touch-action on the parent body doesn't reach here.
        const styleNode = doc.createElement("style");
        styleNode.textContent = `html,body{touch-action:manipulation;-webkit-touch-callout:none;}`;
        doc.head?.appendChild(styleNode);

        let sx = 0, sy = 0, st = 0, moved = false;
        const SWIPE_MIN = 50;
        const VERTICAL_TOLERANCE = 60;
        const TIME_LIMIT = 600;

        // Any new pointer interaction inside the page tears the popover down.
        // A fresh selection will re-summon it via the `selected` event.
        doc.addEventListener("mousedown", hideSelectionPopover);

        doc.addEventListener("touchstart", (e) => {
          const t = e.touches[0];
          sx = t.clientX; sy = t.clientY; st = Date.now(); moved = false;
          hideSelectionPopover();
        }, { passive: true });

        doc.addEventListener("touchmove", (e) => {
          const t = e.touches[0];
          if (Math.abs(t.clientX - sx) > 6 || Math.abs(t.clientY - sy) > 6) moved = true;
        }, { passive: true });

        doc.addEventListener("touchend", (e) => {
          const elapsed = Date.now() - st;
          const t = e.changedTouches[0];
          const dx = t.clientX - sx;
          const dy = Math.abs(t.clientY - sy);
          // Swipe → page turn
          if (elapsed < TIME_LIMIT && Math.abs(dx) >= SWIPE_MIN && dy <= VERTICAL_TOLERANCE) {
            if (dx > 0) navigateEpub("prev");
            else navigateEpub("next");
            return;
          }
          // Plain tap (no movement, no selection) → toggle chrome
          if (!moved && elapsed < 350) {
            const sel = win.getSelection();
            if (sel && sel.toString().trim()) return;
            const target = e.target.closest("a, button, input, textarea, select");
            if (target) return;
            toggleImmersive();
          }
        }, { passive: true });

        // Desktop: clicks inside the iframe should also toggle chrome
        doc.addEventListener("click", (e) => {
          // Touch handler already toggled — avoid double-toggle on devices
          // that fire both touchend and click.
          if (st && Date.now() - st < 600) return;
          const sel = win.getSelection();
          if (sel && sel.toString().trim()) return;
          if (e.target.closest("a, button, input, textarea, select")) return;
          toggleImmersive();
        });

        // The "selected" event only fires when text becomes selected. Clearing
        // the selection produces no event, so the popover would linger. Watch
        // for selection changes inside the iframe and hide it when empty.
        doc.addEventListener("selectionchange", () => {
          const sel = win.getSelection();
          if (!sel || !sel.toString().trim()) hideSelectionPopover();
        });
      });

      // ---- Highlight overlay ----
      const HIGHLIGHT_COLORS = {
        amber: "#d6ad68",
        sage:  "#8d9b77",
        rose:  "#c98072",
      };
      const stylesFor = (color) => ({
        fill: HIGHLIGHT_COLORS[color] || HIGHLIGHT_COLORS.amber,
        "fill-opacity": "0.42",
        "mix-blend-mode": "multiply",
      });
      const HIGHLIGHT_STYLES = stylesFor("amber");
      // id → cfiRange so we can remove the visual overlay on delete
      const annotationIndex = new Map();
      window.__mocoEpubAnnotations = {
        rendition,
        index: annotationIndex,
        remove(id) {
          const cfi = annotationIndex.get(id);
          if (!cfi) return;
          try { rendition.annotations.remove(cfi, "highlight"); } catch (_) {}
          annotationIndex.delete(id);
        },
      };

      // ---- Selection popover ----
      ensureSelectionPopover();
      let pendingSelection = null;

      rendition.on("selected", (cfiRange, contents) => {
        const sel = contents.window.getSelection();
        const text = sel?.toString().trim() || "";
        if (!text || sel.rangeCount === 0) {
          hideSelectionPopover();
          pendingSelection = null;
          return;
        }
        pendingSelection = { cfiRange, text, contents };

        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        const frame = contents.document.defaultView.frameElement;
        const frameRect = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 };
        showSelectionPopoverNear(rect, { left: frameRect.left, top: frameRect.top });
      });

      rendition.on("relocated", hideSelectionPopover);

      attachPopoverHighlight(async () => {
        if (isGuest) {
          hideSelectionPopover();
          guestBlock("save highlights");
          return;
        }
        if (!pendingSelection) return;
        const { cfiRange, text, contents } = pendingSelection;
        const color = window.__mocoActiveHighlightColor?.() || "amber";
        try {
          const payload = await requestJSON(`/api/v1/books/${bookID}/highlights`, {
            method: "POST",
            body: JSON.stringify({ locator: cfiRange, selectedText: text, color }),
          });
          try {
            rendition.annotations.highlight(
              cfiRange,
              { id: payload.highlight.id },
              null,
              "moco-highlight",
              stylesFor(color),
            );
            annotationIndex.set(payload.highlight.id, cfiRange);
          } catch (annErr) {
            console.warn("Could not paint highlight overlay:", annErr);
          }
          const onlyCard = highlightsList?.querySelector(".note-card");
          if (onlyCard && onlyCard.textContent.includes("No highlights")) highlightsList.innerHTML = "";
          highlightsList?.prepend(buildHighlightCard(payload.highlight));
          toast("Highlighted.", "success");
          contents.window.getSelection()?.removeAllRanges();
          hideSelectionPopover();
          pendingSelection = null;
        } catch (err) {
          toast(err.message || "Could not save highlight.", "error");
        }
      });

      // Restore previously saved highlights as visual overlays once the
      // book is open. CFIs that don't resolve (deleted chapters, etc.) are
      // skipped silently.
      try {
        const data = await requestJSON(`/api/v1/books/${bookID}/highlights`);
        (data.items || []).forEach((item) => {
          if (!item.locator || !item.locator.startsWith("epubcfi")) return;
          try {
            rendition.annotations.highlight(
              item.locator,
              { id: item.id },
              null,
              "moco-highlight",
              stylesFor(item.color),
            );
            annotationIndex.set(item.id, item.locator);
          } catch (_) { /* invalid CFI — skip */ }
        });
      } catch (_) {}

    };

    initEpub();
  }

  // ----- PDF reader -----
  if (readerKind === "pdf") {
    const initPdf = async () => {
      while (!window.__mocoPdfjs) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const pdfjsLib = window.__mocoPdfjs;
      const canvas = document.getElementById("pdf-canvas");
      const ctx = canvas.getContext("2d");
      const tocList = document.querySelector("[data-dynamic-toc]");
      const prev = document.querySelector("[data-pdf-prev]");
      const next = document.querySelector("[data-pdf-next]");
      const pageInput = document.querySelector("[data-pdf-page-input]");
      const pageTotal = document.querySelector("[data-pdf-page-total]");
      const pageAnnounce = document.querySelector("[data-pdf-page-announce]");
      const textLayerLeft = document.querySelector("[data-pdf-text-layer-left]");
      const textLayerRight = document.querySelector("[data-pdf-text-layer-right]");

      // Tracks the active TextLayer render per container so a navigation
      // that fires while the previous text layer is still building can
      // cancel it instead of letting two passes race into the same div.
      const textLayerTasks = new Map();
      async function renderTextLayer(container, page, viewport, forPage, offsetLeft = 0) {
        if (!container) return;
        const prior = textLayerTasks.get(container);
        if (prior) { try { prior.cancel(); } catch (_) { /* already done */ } }
        textLayerTasks.delete(container);
        container.replaceChildren();
        if (!page) {
          container.hidden = true;
          container.dataset.pageNum = "";
          return;
        }
        container.hidden = false;
        container.style.setProperty("--scale-factor", String(viewport.scale));
        container.style.width = `${viewport.width}px`;
        container.style.height = `${viewport.height}px`;
        container.style.left = `${offsetLeft}px`;
        container.dataset.pageNum = String(forPage);
        try {
          const textLayer = new pdfjsLib.TextLayer({
            textContentSource: page.streamTextContent(),
            container,
            viewport,
          });
          textLayerTasks.set(container, textLayer);
          await textLayer.render();
        } catch (_) {
          // Cancelled by a newer navigation — expected.
        } finally {
          if (textLayerTasks.get(container)) textLayerTasks.delete(container);
        }
      }
      let pdf;
      try {
        pdf = await pdfjsLib.getDocument(fileURL).promise;
      } catch (error) {
        toast("Could not load PDF.", "error");
        return;
      }
      let pageNum = 1;
      let rendering = false;

      const stage = document.querySelector(".pdf-stage");

      // Spread mode: viewport is wide enough AND the user hasn't forced
      // single-page in settings. Mirrors the EPUB spread rules so settings
      // are consistent across formats. minSpreadWidth=900 matches EPUB.
      const SPREAD_MIN_WIDTH = 900;
      const isSpreadMode = () => {
        const setting = window.__mocoReaderSettings?.settings?.spread || "auto";
        if (setting === "single") return false;
        return stage.clientWidth >= SPREAD_MIN_WIDTH && pdf.numPages >= 2;
      };

      // Page-turn animation: snapshot the current canvas to an <img>
      // appended at body level (with position:fixed) and rotate it
      // around its spine edge. The new render lands on the main canvas
      // underneath while the flipping <img> rotates out of view.
      //
      // Why an <img> instead of a <canvas> clone? Browsers GPU-accelerate
      // image transforms reliably; large <canvas> elements under 3D
      // rotation re-rasterize per frame in Chromium and stutter.
      //
      // Why body-level instead of inside .pdf-stage? Anything inside the
      // stage feeds into the stage's overflow:auto, which made the
      // browser briefly show scrollbars while the ghost was attached
      // even with overflow-x:hidden on the stage. position:fixed at body
      // level sidesteps that entirely — body has overflow:hidden so the
      // rotated edge just clips against the viewport.
      //
      // Only fires for explicit prev/next nav — TOC jumps, resize, and
      // initial render skip animation (direction=null).
      // Page-turn animation. Three nested elements at body level:
      //
      //   .pdf-flip-clip   — fixed, overflow:hidden, sized to the canvas
      //                      viewport rect. Confines the rotation to the
      //                      page's footprint so the flip doesn't leak
      //                      into surrounding chrome. Holds perspective.
      //   .pdf-flip-page   — transform-style: preserve-3d, rotates the
      //                      full 180° around its spine edge.
      //   .pdf-flip-face   — two children: front = <img> snapshot of the
      //                      outgoing page; back = paper-textured div
      //                      pre-rotated 180° so it reads right-side-up
      //                      at the end of the flip.
      //
      // This mirrors how archive.org's BookReader and turn.js do it.
      // A two-faced 180° flip reads as a paper page being turned over;
      // a one-faced 90° rotate reads as a card being flicked away.
      const PAGE_TURN_MS = 520;
      const startPageTurnGhost = (direction) => {
        if (!direction || !canvas.width || !canvas.height) return;
        // JPEG (not PNG) — snapshot is only seen for ~500ms, encoding
        // PNG would block the main thread ~5x longer for no real
        // perceived quality difference on book pages.
        let dataURL;
        try { dataURL = canvas.toDataURL("image/jpeg", 0.85); } catch (_) { return; }
        const rect = canvas.getBoundingClientRect();
        const clip = document.createElement("div");
        clip.className = "pdf-flip-clip";
        clip.style.left = `${rect.left}px`;
        clip.style.top = `${rect.top}px`;
        clip.style.width = `${rect.width}px`;
        clip.style.height = `${rect.height}px`;
        const page = document.createElement("div");
        page.className = `pdf-flip-page is-turn-${direction}`;
        const front = document.createElement("img");
        front.className = "pdf-flip-face pdf-flip-face-front";
        front.src = dataURL;
        front.alt = "";
        const back = document.createElement("div");
        back.className = "pdf-flip-face pdf-flip-face-back";
        page.appendChild(front);
        page.appendChild(back);
        clip.appendChild(page);
        document.body.appendChild(clip);
        setTimeout(() => clip.remove(), PAGE_TURN_MS);
      };

      const renderPage = async (num, direction = null) => {
        if (rendering) return;
        rendering = true;
        startPageTurnGhost(direction);
        try {
          const dpr = window.devicePixelRatio || 1;
          const stageW = Math.max(stage.clientWidth - 24, 200);
          const stageH = Math.max(stage.clientHeight - 40, 200);
          // Portrait stages (mobile, narrow windows) read as too "tall"
          // for a portrait PDF page — fit-page leaves the canvas tiny
          // with vast empty space. We fit by width instead so the page
          // is actually readable; the stage scrolls if the page ends up
          // taller. Landscape stages (typical desktop) keep fit-page so
          // the whole page is visible without scrolling.
          const stageIsPortrait = stageH > stageW;

          if (isSpreadMode()) {
            // Match the physical-book convention: cover alone on page 1,
            // then facing pairs from page 2 onward — (1), (2,3), (4,5), …
            // This gives left/right pages the same parity as the printed
            // book so spreads "feel right". For PDFs without a cover page
            // it still works — page 1 just sits on its own briefly before
            // the user clicks Next.
            let leftNum, rightNum;
            if (num <= 1) {
              leftNum = 1;
              rightNum = 0;
            } else {
              leftNum = num % 2 === 0 ? num : num - 1;
              rightNum = leftNum + 1 <= pdf.numPages ? leftNum + 1 : 0;
            }
            const leftPage = await pdf.getPage(leftNum);
            const rightPage = rightNum > 0 ? await pdf.getPage(rightNum) : null;

            const lBase = leftPage.getViewport({ scale: 1 });
            const rBase = rightPage ? rightPage.getViewport({ scale: 1 }) : null;
            const totalW = lBase.width + (rBase ? rBase.width : 0);
            const maxH = Math.max(lBase.height, rBase ? rBase.height : 0);
            // Spread mode: fit the whole spread to the stage so it
            // never causes scrolling. Brown side-margins are an
            // unavoidable consequence of the stage aspect ratio not
            // matching the spread aspect ratio — we accept that over
            // making the user scroll on desktop.
            const fitScale = Math.min(stageW / totalW, stageH / maxH);

            const lvp = leftPage.getViewport({ scale: fitScale * dpr });
            const rvp = rightPage ? rightPage.getViewport({ scale: fitScale * dpr }) : null;

            canvas.width = lvp.width + (rvp ? rvp.width : 0);
            canvas.height = Math.max(lvp.height, rvp ? rvp.height : 0);
            canvas.style.width = `${canvas.width / dpr}px`;
            canvas.style.height = `${canvas.height / dpr}px`;

            // Clear so a wider previous render doesn't leak through into
            // the now-narrower (or solo last-page) view.
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            await leftPage.render({ canvasContext: ctx, viewport: lvp }).promise;
            if (rightPage && rvp) {
              ctx.save();
              ctx.translate(lvp.width, 0);
              await rightPage.render({ canvasContext: ctx, viewport: rvp }).promise;
              ctx.restore();
            }

            // Text layers — one per page, sized in CSS pixels (canvas
            // uses DPR-scaled pixels). The right layer is offset by the
            // left page's CSS width so spans land over the right half
            // of the canvas. fitScale is the CSS-pixel viewport scale.
            const lCssVp = leftPage.getViewport({ scale: fitScale });
            const rCssVp = rightPage ? rightPage.getViewport({ scale: fitScale }) : null;
            renderTextLayer(textLayerLeft, leftPage, lCssVp, leftNum, 0);
            renderTextLayer(textLayerRight, rightPage, rCssVp, rightNum, rCssVp ? lCssVp.width : 0);

            pageNum = leftNum;
            if (pageInput) {
              pageInput.value = String(leftNum);
              pageInput.max = String(pdf.numPages);
            }
            if (pageTotal) {
              // In spread mode we used to render `–${rightNum} / N` here,
              // which displayed as the input (e.g. "10") followed by a
              // detached " –11 / 1196" — the en-dash next to "11" read as
              // "negative 11". Just show the total; the fact that two
              // pages are visible is already obvious from the spread.
              pageTotal.textContent = `/ ${pdf.numPages}`;
            }
            if (prev) prev.disabled = leftNum <= 1;
            // "Next" is disabled when we're already showing the last
            // possible page — either the right slot is the last page, or
            // (when total is even and on the last spread) the left slot is.
            if (next) next.disabled = (rightNum === pdf.numPages) || (rightNum === 0 && leftNum === pdf.numPages);
            const spreadLabel = rightNum > 0
              ? `Pages ${leftNum}–${rightNum} of ${pdf.numPages}`
              : `Page ${leftNum} of ${pdf.numPages}`;
            canvas.setAttribute("aria-label", spreadLabel);
            if (pageAnnounce && direction) pageAnnounce.textContent = spreadLabel;
            setReaderPosition(`page:${leftNum}`, `Page ${leftNum}`);
            await saveProgress(`page:${leftNum}`, (leftNum / pdf.numPages) * 100);
            return;
          }

          // Single-page mode — fit one page to the stage.
          const page = await pdf.getPage(num);
          const base = page.getViewport({ scale: 1 });
          // Mobile (portrait stage): fit to width so the page is large
          // enough to actually read, allow vertical scroll. Desktop
          // (landscape stage): fit page so the whole thing is visible
          // without scrolling, since portrait PDFs already fit landscape
          // monitors comfortably.
          const fitScale = stageIsPortrait
            ? stageW / base.width
            : Math.min(stageW / base.width, stageH / base.height);

          const viewport = page.getViewport({ scale: fitScale * dpr });
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          canvas.style.width = `${viewport.width / dpr}px`;
          canvas.style.height = `${viewport.height / dpr}px`;
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport }).promise;

          // Text layer in CSS pixels over the canvas; right layer hidden.
          const cssViewport = page.getViewport({ scale: fitScale });
          renderTextLayer(textLayerLeft, page, cssViewport, num, 0);
          renderTextLayer(textLayerRight, null);
          if (pageInput) {
            pageInput.value = String(num);
            pageInput.max = String(pdf.numPages);
          }
          if (pageTotal) pageTotal.textContent = `/ ${pdf.numPages}`;
          if (prev) prev.disabled = num <= 1;
          if (next) next.disabled = num >= pdf.numPages;
          const singleLabel = `Page ${num} of ${pdf.numPages}`;
          canvas.setAttribute("aria-label", singleLabel);
          if (pageAnnounce && direction) pageAnnounce.textContent = singleLabel;
          setReaderPosition(`page:${num}`, `Page ${num}`);
          await saveProgress(`page:${num}`, (num / pdf.numPages) * 100);
        } finally {
          rendering = false;
        }
      };

      // Re-render when the user toggles Auto/Single in reader settings.
      window.__mocoReaderSettings?.registerPdfSpreadHook(() => {
        renderPage(pageNum);
      });
      jumpToLocator = (locator) => {
        if (!locator) return;
        const m = /^page:(\d+)$/.exec(locator);
        if (!m) return;
        const target = Math.min(Math.max(parseInt(m[1], 10) || 1, 1), pdf.numPages);
        pageNum = target;
        renderPage(pageNum);
      };

      // Re-render the current page when the viewport changes (rotation,
      // window resize, immersive toggle changing the stage height).
      let resizeTimer = null;
      window.addEventListener("resize", () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => renderPage(pageNum), 150);
      });

      try {
        const data = await loadProgress();
        const locator = data.progress?.locator || "";
        if (locator.startsWith("page:")) {
          const parsed = Number(locator.split(":")[1]);
          if (parsed > 0) pageNum = parsed;
        }
      } catch (_) { /* fresh book */ }
      await renderPage(pageNum);

      // First page has rasterized — fade out the loading overlay so the
      // user sees their actual content instead of a blank stage. Mirrors
      // the EPUB flow above.
      const pdfLoadingEl = stage.querySelector("[data-reader-loading]");
      if (pdfLoadingEl) {
        pdfLoadingEl.classList.add("is-fading");
        setTimeout(() => pdfLoadingEl.remove(), 280);
      }

      const goPrev = () => {
        if (pageNum <= 1) return;
        if (isSpreadMode()) {
          // Spread navigation respects the cover-alone convention:
          //   from (4,5) prev = (2,3); from (2,3) prev = (1); from (1) stop.
          if (pageNum <= 3) {
            pageNum = 1;
          } else {
            pageNum = pageNum - 2;
          }
        } else {
          pageNum = Math.max(1, pageNum - 1);
        }
        renderPage(pageNum, "prev");
      };
      const goNext = () => {
        if (pageNum >= pdf.numPages) return;
        if (isSpreadMode()) {
          // From page 1 (alone), Next goes to (2,3). From (2,3) → (4,5), …
          if (pageNum === 1) {
            pageNum = Math.min(2, pdf.numPages);
          } else {
            pageNum = Math.min(pdf.numPages, pageNum + 2);
          }
        } else {
          pageNum = Math.min(pdf.numPages, pageNum + 1);
        }
        renderPage(pageNum, "next");
      };
      prev?.addEventListener("click", goPrev);
      next?.addEventListener("click", goNext);

      const goToPage = (target) => {
        const n = Math.max(1, Math.min(pdf.numPages, target | 0));
        if (n === pageNum) return;
        const direction = n > pageNum ? "next" : "prev";
        pageNum = n;
        renderPage(pageNum, direction);
      };
      pageInput?.addEventListener("change", () => goToPage(Number(pageInput.value)));
      pageInput?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          goToPage(Number(pageInput.value));
          pageInput.blur();
        }
      });

      document.addEventListener("keydown", (event) => {
        if (event.target.matches("input,textarea,select")) return;
        if (event.key === "ArrowLeft") goPrev();
        if (event.key === "ArrowRight") goNext();
      });

      try {
        const outline = await pdf.getOutline();
        tocList.innerHTML = "";
        if (!outline || outline.length === 0) {
          const li = document.createElement("li");
          const span = document.createElement("span");
          span.style.padding = "12px 14px";
          span.style.display = "block";
          span.textContent = "No outline available.";
          li.appendChild(span);
          tocList.appendChild(li);
        } else {
          // Resolve a PDF outline destination into a 1-based page number.
          // dest can be a string (named destination — needs lookup) or an
          // array whose first element is a page reference. Returns 0 on
          // failure so the click is silently ignored.
          const destToPage = async (dest) => {
            try {
              let arr = dest;
              if (typeof arr === "string") arr = await pdf.getDestination(arr);
              if (!arr || !arr.length) return 0;
              const pageIndex = await pdf.getPageIndex(arr[0]);
              return (pageIndex || 0) + 1;
            } catch (_) { return 0; }
          };
          const renderItems = (items, depth = 0) => {
            items.forEach((item) => {
              const li = document.createElement("li");
              const button = document.createElement("button");
              button.type = "button";
              button.textContent = item.title || "Untitled";
              if (depth > 0) button.style.paddingLeft = `${14 + depth * 14}px`;
              button.addEventListener("click", async () => {
                const target = await destToPage(item.dest);
                if (target > 0) {
                  pageNum = Math.min(target, pdf.numPages);
                  renderPage(pageNum);
                }
                closeAllPanels();
              });
              li.appendChild(button);
              tocList.appendChild(li);
              if (item.items?.length) renderItems(item.items, depth + 1);
            });
          };
          renderItems(outline);
        }
      } catch (_) {
        tocList.innerHTML = "";
        const li = document.createElement("li");
        li.textContent = "No outline available.";
        tocList.appendChild(li);
      }

      // Settings panel "Enter immersive view" — for PDF only. Closes the
      // panel, then triggers immersive (chrome hides). Tap the page to
      // bring controls back; the FAB stays visible regardless.
      const immersiveBtn = document.querySelector("[data-pdf-immersive-toggle]");
      if (immersiveBtn) {
        immersiveBtn.addEventListener("click", () => {
          closeAllPanels();
          // Defer one frame so the panel close animation runs first.
          requestAnimationFrame(() => {
            readerApp.classList.add("is-immersive");
            syncFloatingClose();
          });
        });
      }

      // Open the continuous-scroll overlay (all pages stacked + zoom +
      // native browser fullscreen). Used by both the settings-panel link
      // (mobile entry point — topbar fullscreen is hidden there) and the
      // topbar fullscreen button via window.__mocoOpenPdfContinuous below.
      const openContinuous = async () => {
        closeAllPanels();
        await openPdfContinuousScroll(pdf, pageNum, bookID, isGuest, triggerPdfPageNote, (n) => {
          pageNum = Math.max(1, Math.min(pdf.numPages, n));
          renderPage(pageNum);
        });
      };

      const fullscreenBtn = document.querySelector("[data-pdf-fullscreen-toggle]");
      if (fullscreenBtn) {
        fullscreenBtn.addEventListener("click", openContinuous);
      }

      // Topbar fullscreen button routes here for PDFs (vs. plain browser
      // fullscreen for EPUB/MD). Title swap signals what it actually does.
      // Cleared on close so a later non-PDF reader (if SPA) gets default.
      window.__mocoOpenPdfContinuous = openContinuous;
      const topbarFsBtn = document.querySelector("[data-fullscreen-toggle]");
      if (topbarFsBtn) {
        topbarFsBtn.title = "Continuous scroll (fullscreen)";
        topbarFsBtn.setAttribute("aria-label", "Open continuous scroll");
      }

      // Report the PDF's total page count back to the server. The server
      // uses it to compute a real reading-time estimate (pages × ~1.2 min)
      // and to display "X pages" on the book detail page. Best-effort —
      // failures are silent (the dashboard estimate from file size is the
      // fallback). isGuest skips since guests can't write.
      if (!isGuest && pdf?.numPages) {
        requestJSON(`/api/v1/books/${bookID}/total-pages`, {
          method: "PUT",
          body: JSON.stringify({ totalPages: pdf.numPages }),
        }).catch(() => { /* ignore — purely optimistic */ });
      }

      // Accepts an optional page number override so the fullscreen
      // continuous-scroll viewer can attach the note to whichever page
      // the user is currently scrolled to (the FAB in paginated mode
      // omits the arg and uses the closure's pageNum).
      const triggerPdfPageNote = async (forPage) => {
        const target = (forPage && forPage > 0) ? forPage : pageNum;
        const note = await openTextPrompt({
          title: `Add a note for page ${target}`,
          body: "Tip: you can also select text on the page to highlight it. This button is for typed notes attached to the whole page — useful for scanned PDFs without selectable text.",
          placeholder: "What stood out on this page?",
          confirmLabel: "Save note",
        });
        if (!note) return;
        await saveHighlight(`page:${target}`, note);
      };

      // ---- Text-selection highlights (paginated mode) ----
      // The text layers built by renderTextLayer hold transparent spans
      // positioned over each glyph. A selection inside one of those
      // layers becomes a highlight tied to that layer's page number.
      ensureSelectionPopover();
      let pdfPendingSelection = null;

      const pageNumFromSelection = (sel) => {
        const anchor = sel.anchorNode?.nodeType === Node.TEXT_NODE
          ? sel.anchorNode.parentElement
          : sel.anchorNode;
        const layer = anchor?.closest?.("[data-pdf-text-layer-left], [data-pdf-text-layer-right]");
        const n = layer ? parseInt(layer.dataset.pageNum || "", 10) : NaN;
        return Number.isFinite(n) && n > 0 ? n : null;
      };

      const settlePdfSelection = () => {
        const sel = window.getSelection();
        const text = sel ? sel.toString().trim() : "";
        if (!text || !sel || sel.rangeCount === 0) {
          hideSelectionPopover();
          pdfPendingSelection = null;
          return;
        }
        const forPage = pageNumFromSelection(sel);
        if (!forPage) {
          hideSelectionPopover();
          pdfPendingSelection = null;
          return;
        }
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        pdfPendingSelection = { text, page: forPage };
        showSelectionPopoverNear(rect);
      };

      document.addEventListener("mouseup", () => setTimeout(settlePdfSelection, 10));
      document.addEventListener("touchend", () => setTimeout(settlePdfSelection, 10), { passive: true });
      document.addEventListener("selectionchange", () => {
        const sel = window.getSelection();
        if (!sel || !sel.toString().trim()) {
          hideSelectionPopover();
          pdfPendingSelection = null;
        }
      });

      attachPopoverHighlight(async () => {
        if (isGuest) {
          hideSelectionPopover();
          guestBlock("save highlights");
          return;
        }
        if (!pdfPendingSelection) return;
        const { text, page: forPage } = pdfPendingSelection;
        const color = window.__mocoActiveHighlightColor?.() || "amber";
        try {
          const payload = await requestJSON(`/api/v1/books/${bookID}/highlights`, {
            method: "POST",
            body: JSON.stringify({ locator: `page:${forPage}`, selectedText: text, color }),
          });
          clearEmptyHighlightState();
          highlightsList?.prepend(buildHighlightCard(payload.highlight));
          currentHighlights.unshift(payload.highlight);
          toast("Highlighted.", "success");
        } catch (err) {
          toast(err.message || "Could not save highlight.", "error");
        } finally {
          window.getSelection()?.removeAllRanges();
          hideSelectionPopover();
          pdfPendingSelection = null;
        }
      });

      // Floating action button — primary entry point for "add a note for
      // this page." Always-visible, fixed bottom-right of the reader so
      // users don't have to dig through the Highlights sidebar to find it.
      // Skipped for guests (they can't save anything).
      // Created with [hidden] so it doesn't render until the first PDF
      // page has actually painted — otherwise the user sees a stray
      // "Add note" pill floating over the loading state for a beat.
      if (!isGuest) {
        const stageContainer = document.querySelector(".ebook-stage-full");
        if (stageContainer && !stageContainer.querySelector(".reader-fab")) {
          const fab = document.createElement("button");
          fab.type = "button";
          fab.className = "reader-fab";
          fab.hidden = true;
          fab.setAttribute("aria-label", "Add a note for this page");
          fab.setAttribute("title", "Add a note for this page");
          fab.innerHTML = '<svg class="reader-fab-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4z"/></svg><span class="reader-fab-label">Add note</span>';
          fab.addEventListener("click", triggerPdfPageNote);
          stageContainer.appendChild(fab);
          // Reveal on the next frame after a successful initial render —
          // we're already past `await renderPage(pageNum)` here.
          requestAnimationFrame(() => { fab.hidden = false; });
        }
      }

      // Keep the in-panel button too for users who go via the Highlights
      // sidebar — but move it to the TOP of the panel so it's the first
      // thing visible, not buried under the description text.
      const notesCopy = document.querySelector('[data-reader-panel="notes"] .notes-copy');
      if (notesCopy && !notesCopy.querySelector("[data-add-pdf-note]")) {
        const addPdfNoteBtn = document.createElement("button");
        addPdfNoteBtn.type = "button";
        addPdfNoteBtn.className = "button primary";
        addPdfNoteBtn.setAttribute("data-add-pdf-note", "");
        addPdfNoteBtn.textContent = "Add page note";
        addPdfNoteBtn.addEventListener("click", triggerPdfPageNote);
        notesCopy.insertBefore(addPdfNoteBtn, notesCopy.firstChild);
      }
    };
    initPdf();
  }

  // ---------- Bookmarks panel ----------
  // Backend already exposes /api/v1/books/{id}/bookmarks (GET/POST) and
  // DELETE /api/v1/bookmarks/{id}. Reader-kind blocks above keep latestLocator
  // / latestLabel up-to-date and set jumpToLocator so this module can be
  // format-agnostic.
  const bookmarksList = document.querySelector("[data-bookmarks-list]");
  const addBookmarkBtn = document.querySelector("[data-add-bookmark]");

  function renderBookmarks(items) {
    if (!bookmarksList) return;
    if (!items.length) {
      bookmarksList.innerHTML = `<article class="note-card" data-bookmarks-empty><p>No bookmarks yet.</p></article>`;
      return;
    }
    bookmarksList.innerHTML = items.map((b) => {
      const safeLabel = (b.label || b.locator || "Bookmark").replace(/[<>&"]/g, (c) => ({"<":"&lt;",">":"&gt;","&":"&amp;","\"":"&quot;"})[c]);
      const safeLocator = (b.locator || "").replace(/"/g, "&quot;");
      const when = b.createdAt ? new Date(b.createdAt).toLocaleDateString() : "";
      return `
        <article class="note-card" data-bookmark-id="${b.id}">
          <p><strong>${safeLabel}</strong>${when ? ` <span class="note-meta">· ${when}</span>` : ""}</p>
          <div class="book-panel-actions">
            <button type="button" class="text-link" data-jump-bookmark="${safeLocator}">Jump to bookmark</button>
            <button type="button" class="text-link destructive" data-delete-bookmark="${b.id}">Delete</button>
          </div>
        </article>`;
    }).join("");
  }

  async function loadBookmarks() {
    if (!bookmarksList || isGuest) return;
    try {
      const data = await requestJSON(`/api/v1/books/${bookID}/bookmarks`);
      renderBookmarks(data.items || []);
    } catch (_) {
      bookmarksList.innerHTML = `<article class="note-card"><p>Couldn't load bookmarks.</p></article>`;
    }
  }

  addBookmarkBtn?.addEventListener("click", async () => {
    if (isGuest) { guestBlock("save bookmarks"); return; }
    if (!latestLocator) { toast("Open a page first.", "error"); return; }
    try {
      await requestJSON(`/api/v1/books/${bookID}/bookmarks`, {
        method: "POST",
        body: JSON.stringify({ locator: latestLocator, label: latestLabel || latestLocator }),
      });
      toast("Bookmarked.", "success");
      loadBookmarks();
    } catch (_) {
      toast("Couldn't save bookmark.", "error");
    }
  });

  bookmarksList?.addEventListener("click", async (event) => {
    const jump = event.target.closest("[data-jump-bookmark]");
    if (jump) {
      const locator = jump.getAttribute("data-jump-bookmark");
      if (typeof jumpToLocator === "function") {
        jumpToLocator(locator);
      } else {
        toast("Reader not ready.", "error");
      }
      // Close the panel after jumping so the user sees the page they landed on.
      document.querySelectorAll("[data-reader-panel]").forEach((p) => p.classList.remove("is-open"));
      return;
    }
    const del = event.target.closest("[data-delete-bookmark]");
    if (del) {
      const ok = await openConfirm({
        title: "Delete bookmark?",
        body: "This can't be undone.",
        confirmLabel: "Delete",
        danger: true,
      });
      if (!ok) return;
      try {
        await requestJSON(`/api/v1/bookmarks/${del.getAttribute("data-delete-bookmark")}`, { method: "DELETE" });
        loadBookmarks();
      } catch (_) {
        toast("Couldn't delete bookmark.", "error");
      }
    }
  });

  // Refresh the list when the panel is opened so newly added bookmarks from
  // another tab/device show up without a hard reload.
  document.querySelectorAll('[data-reader-toggle="bookmarks"]').forEach((btn) => {
    btn.addEventListener("click", () => loadBookmarks());
  });
  loadBookmarks();
}
