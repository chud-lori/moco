// ---------- Service Worker registration ----------
// Self-healing strategy so users with a stale SW pick up new deploys without
// manual unregister. Three pieces:
//  1. updateViaCache:"none" → browser never serves /sw.js from HTTP cache.
//  2. Active update() on each page load → forces an immediate freshness check.
//  3. controllerchange listener → prompt the user with a Reload/Later toast
//     when the new SW takes control. We used to silently reload here, but
//     with AssetVersion bumping on every commit a chatty push session would
//     yank the page from under anyone mid-read. The new SW takes effect on
//     the next navigation regardless, so "Later" is a safe fallback.
if ("serviceWorker" in navigator && location.protocol !== "http:") {
  // Snapshot whether a controller already exists BEFORE registering. This
  // distinguishes "first SW install on this page" (no prior controller —
  // happens on every fresh incognito session) from "a newer SW just took
  // over an existing one" (the only case we want to prompt about). Without
  // this, the post-skipWaiting+clients.claim sequence in sw.js fires
  // controllerchange on first install and looks like an update to the
  // user — leading to the "A new version is ready." toast on a fresh
  // incognito visit, which is jarring and false.
  const hadInitialController = !!navigator.serviceWorker.controller;
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js", { updateViaCache: "none" })
      .then((reg) => {
        // Force an update check on every load. Cheap on the wire (sw.js is
        // tiny and Cache-Control: no-cache means a 304 most of the time).
        reg.update().catch(() => {});
      })
      .catch(() => {});

    let reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloaded) return;
      if (!hadInitialController) return; // first install — not a real update
      if (sessionStorage.getItem("moco:swReloadDismissed") === "1") return;
      showUpdateToast(() => {
        reloaded = true;
        window.location.reload();
      });
    });
  });
}

// Removes offline book copies and unsent positions so a shared device keeps none of them.
async function clearOfflineReading() {
  localStorage.removeItem("moco-progress-queue");
  if ("caches" in window) await caches.delete("moco-books").catch(() => {});
}
