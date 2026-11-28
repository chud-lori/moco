// ---------- Auto-submitting filter forms (AJAX swap) ----------
// Forms with data-results-target="<selector>" fetch ?fragment=1 and replace
// the matching container's innerHTML instead of reloading the whole page.
function wireAutoSubmitForm(form) {
  if (form.dataset.wired === "1") return;
  form.dataset.wired = "1";
  const targetSelector = form.dataset.resultsTarget;
  let inflight = null;

  async function applyFilters() {
    const action = form.getAttribute("action") || window.location.pathname;
    const params = new URLSearchParams(new FormData(form));
    const url = `${action}?${params.toString()}`;

    if (!targetSelector) {
      window.location.assign(url);
      return;
    }
    const target = document.querySelector(targetSelector);
    if (!target) {
      window.location.assign(url);
      return;
    }

    history.replaceState(null, "", url);

    if (inflight) inflight.abort();
    inflight = new AbortController();
    target.classList.add("is-loading");
    try {
      const res = await fetch(`${url}${url.includes("?") ? "&" : "?"}fragment=1`, {
        headers: { "X-Fragment": "1", Accept: "text/html" },
        signal: inflight.signal,
        credentials: "same-origin",
      });
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const html = await res.text();
      target.innerHTML = html;
      wireBookCardActions(target);
    } catch (err) {
      if (err.name !== "AbortError") {
        toast(err.message || "Could not update results.", "error");
      }
    } finally {
      target.classList.remove("is-loading");
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    applyFilters();
  });
  form.querySelectorAll("select").forEach((select) => {
    select.addEventListener("change", applyFilters);
  });
  form.querySelectorAll('input[type="search"], input[type="text"]').forEach((input) => {
    let timer = null;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(applyFilters, 350);
    });
  });
}

document.querySelectorAll("form[data-auto-submit]").forEach(wireAutoSubmitForm);

// ---------- SPA-style top-nav navigation ----------
// Intercepts clicks on top-nav links between dashboard/quotes/stats/discover
// and swaps the <main> content via fetch instead of a full reload. The
// reader, settings, and login pages are excluded — they keep full-page loads.
const SPA_PATHS = ["/app", "/quotes", "/stats", "/discover"];

function isSpaPath(pathname) {
  return SPA_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/") || pathname.startsWith(p + "?"));
}

// Tracks the path+search currently rendered into <main>. Used by the
// popstate handler to skip pointless re-renders when the URL changed for
// reasons other than SPA navigation (e.g. book modal opens push /books/X,
// closing pops back to the same /app URL that's already on screen).
// Re-rendering would scroll back to top and lose the user's place.
let lastSpaPath = window.location.pathname + window.location.search;

async function spaNavigate(target, push) {
  const main = document.querySelector("main#main");
  if (!main) { window.location.assign(target); return; }
  main.classList.add("is-spa-loading");
  try {
    const res = await fetch(target, {
      headers: { Accept: "text/html" },
      credentials: "same-origin",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const newMain = doc.querySelector("main#main");
    if (!newMain) throw new Error("destination has no <main>");

    // Sync the .page-shell class — settings/auth use `page-shell-narrow`
    // (760px max), the rest use `page-shell` (1240px). Without this, going
    // from /settings → /app via SPA leaves the narrow class on, squishing
    // the dashboard until a hard refresh.
    const newShell = doc.querySelector(".page-shell");
    const currentShell = document.querySelector(".page-shell");
    if (newShell && currentShell) {
      currentShell.className = newShell.className;
    }

    // Swap the topbar — the landing page renders its own custom topbar
    // (Sign in / Dashboard buttons), while every other page uses the
    // shared primary_topbar (display name + Log out). After login on the
    // landing page, navigating to /app via SPA needs to replace the
    // header too; otherwise the user sees the logged-out chrome over a
    // logged-in dashboard until the next full refresh.
    const newTopbar = doc.querySelector(".topbar");
    const currentTopbar = document.querySelector(".topbar");
    if (newTopbar && currentTopbar) {
      currentTopbar.replaceWith(newTopbar);
    }

    main.innerHTML = newMain.innerHTML;
    document.title = doc.title;

    // Sync the topbar's active-page state without losing event listeners by
    // mirroring aria-current attributes from the response.
    const newLinks = doc.querySelectorAll(".topnav a");
    document.querySelectorAll(".topnav a").forEach((link, i) => {
      const fresh = newLinks[i];
      if (!fresh) return;
      if (fresh.hasAttribute("aria-current")) {
        link.setAttribute("aria-current", fresh.getAttribute("aria-current"));
      } else {
        link.removeAttribute("aria-current");
      }
    });

    // Re-wire dynamic handlers in the swapped content.
    wireBookCardActions(main);
    main.querySelectorAll("form[data-auto-submit]").forEach(wireAutoSubmitForm);

    if (push) history.pushState({ spa: true }, "", target);
    lastSpaPath = target;
    window.scrollTo(0, 0);
  } catch (err) {
    // On failure, fall back to a full navigation so the user isn't stuck.
    console.warn("SPA navigation failed, falling back:", err);
    window.location.assign(target);
  } finally {
    main.classList.remove("is-spa-loading");
  }
}

document.addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  const link = event.target.closest("a");
  if (!link) return;
  if (link.target === "_blank" || link.hasAttribute("download")) return;
  if (link.getAttribute("data-spa") === "off") return;
  let url;
  try { url = new URL(link.href, window.location.origin); }
  catch (_) { return; }
  if (url.origin !== window.location.origin) return;
  if (!isSpaPath(url.pathname)) return;
  // Don't intercept hash-only links.
  if (url.pathname === window.location.pathname && url.hash) return;
  // Don't SPA-navigate AWAY from the reader: the reader puts a fixed topbar
  // and a `reader-body-paginated` class on <body>, both outside <main>. SPA
  // would swap <main> but leave that chrome behind, so the close buttons
  // would appear to do nothing useful. Force a real navigation instead.
  if (document.body.classList.contains("reader-body")) return;
  event.preventDefault();
  spaNavigate(url.pathname + url.search + url.hash, true);
});

window.addEventListener("popstate", () => {
  if (!isSpaPath(window.location.pathname)) return;
  const current = window.location.pathname + window.location.search;
  // Skip if the visible <main> already matches the URL — happens when the
  // book modal pops history.back() to dismiss /books/X over an /app screen
  // we never actually left. Re-rendering would scroll the user to the top.
  if (current === lastSpaPath) return;
  spaNavigate(current, false);
});
