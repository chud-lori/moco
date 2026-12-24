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

// Removes offline book copies, unsent positions and reader settings so a shared device keeps none of them.
async function clearOfflineReading() {
  Object.keys(localStorage)
    .filter((key) => key === "moco-progress-queue" || key.startsWith("moco-reader-settings"))
    .forEach((key) => localStorage.removeItem(key));
  const controller = navigator.serviceWorker?.controller;
  if (controller) {
    // The worker stops its downloads first, so none can re-create the cache after it is deleted.
    await new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = resolve;
      controller.postMessage({ type: "clear-offline-books" }, [channel.port2]);
      setTimeout(resolve, 1500);
    });
  }
  if ("caches" in window) await caches.delete("moco-books").catch(() => {});
}

async function switchOfflineReadingUser(userID) {
  const previous = localStorage.getItem("moco-current-user");
  if (previous && previous !== userID) await clearOfflineReading();
  if (userID) localStorage.setItem("moco-current-user", userID);
}
