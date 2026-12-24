// ---------- Toast / notification system ----------
function ensureToastStack() {
  let stack = document.querySelector(".toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.className = "toast-stack";
    stack.setAttribute("role", "status");
    stack.setAttribute("aria-live", "polite");
    document.body.appendChild(stack);
  }
  return stack;
}

function toast(message, kind = "info", { autoDismiss = true } = {}) {
  const stack = ensureToastStack();
  const node = document.createElement("div");
  node.className = "toast" + (kind === "error" ? " is-error" : kind === "success" ? " is-success" : "");
  node.setAttribute("role", kind === "error" ? "alert" : "status");

  const text = document.createElement("span");
  text.textContent = message;
  node.appendChild(text);

  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => node.remove());
  node.appendChild(close);

  stack.appendChild(node);

  if (autoDismiss) {
    const ms = kind === "error" ? 6000 : 3000;
    setTimeout(() => node.remove(), ms);
  }
  return node;
}

// showUpdateToast surfaces a sticky "new version ready" prompt with explicit
// Reload / Later actions. Used by the service-worker controllerchange flow
// — see the registration block at the bottom of this file. Guarded against
// duplicate toasts when controllerchange fires more than once per claim.
function showUpdateToast(onReload) {
  const stack = ensureToastStack();
  if (stack.querySelector("[data-sw-update-toast]")) return;
  const node = document.createElement("div");
  node.className = "toast is-update";
  node.setAttribute("data-sw-update-toast", "");
  node.setAttribute("role", "status");

  const text = document.createElement("span");
  text.textContent = "A new version is ready.";
  node.appendChild(text);

  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "toast-action is-primary";
  reloadBtn.textContent = "Reload";
  reloadBtn.addEventListener("click", () => {
    node.remove();
    onReload();
  });
  node.appendChild(reloadBtn);

  const laterBtn = document.createElement("button");
  laterBtn.type = "button";
  laterBtn.className = "toast-action";
  laterBtn.textContent = "Later";
  laterBtn.addEventListener("click", () => {
    sessionStorage.setItem("moco:swReloadDismissed", "1");
    node.remove();
  });
  node.appendChild(laterBtn);

  stack.appendChild(node);
}

// ---------- Scroll-away topbar (mobile only) ----------
// The sticky .topbar pill eats ~100px of viewport on phones, which is
// significant on a content-heavy reading page. Hide it while the user
// scrolls down through the grid and slide it back when they scroll up
// — same affordance Safari / Twitter use. Desktop keeps it always-on
// (the CSS rule that visually hides this is media-queried to ≤767px,
// so adding the class on desktop is inert).
(function setupScrollAwayTopbar() {
  const bar = document.querySelector(".topbar");
  if (!bar) return;
  // Reader pages have their own .reader-topbar with bespoke chrome —
  // this hook only applies to the dashboard-style pages.
  let lastY = window.scrollY;
  let ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      const y = window.scrollY;
      const delta = y - lastY;
      // Always show when near the top so a small scroll bounce after
      // page-load doesn't tuck the bar away before the user sees it.
      if (y < 80) {
        bar.classList.remove("is-tucked-away");
      } else if (delta > 8) {
        bar.classList.add("is-tucked-away");
      } else if (delta < -8) {
        bar.classList.remove("is-tucked-away");
      }
      lastY = y;
      ticking = false;
    });
  }
  window.addEventListener("scroll", onScroll, { passive: true });
})();

// ---------- Modal helpers ----------
function ensureModal() {
  let modal = document.querySelector("[data-modal-root]");
  if (!modal) {
    modal = document.createElement("div");
    modal.className = "modal";
    modal.setAttribute("data-modal-root", "");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    const card = document.createElement("div");
    card.className = "modal-card";
    card.setAttribute("data-modal-card", "");
    modal.appendChild(card);
    document.body.appendChild(modal);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeModal();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && modal.classList.contains("is-open")) closeModal();
    });
  }
  return modal;
}

let modalLastFocus = null;
function closeModal() {
  const modal = document.querySelector("[data-modal-root]");
  if (!modal) return;
  // If a book detail modal is open, popping history is required so the URL
  // returns to the underlying list. Outside-click + Escape also land here.
  const wasBookModal = modal.dataset.bookModal === "1";
  modal.classList.remove("is-open");
  modal.dataset.bookModal = "";
  const card = modal.querySelector("[data-modal-card]");
  card.innerHTML = "";
  // Reset card class — otherwise variants like `is-wide` (set by
  // openBookModal) leak into the next consumer (e.g. openConfirm), which
  // would otherwise render with 640px width + zero padding.
  card.className = "modal-card";
  if (modalLastFocus && typeof modalLastFocus.focus === "function") {
    modalLastFocus.focus();
  }
  modalLastFocus = null;
  if (wasBookModal && history.state && history.state.bookModal) {
    history.back();
  }
}

function openConfirm({ title, body, confirmLabel = "Confirm", cancelLabel = "Cancel", danger = false, link = null }) {
  return new Promise((resolve) => {
    const modal = ensureModal();
    const card = modal.querySelector("[data-modal-card]");
    card.className = "modal-card";
    modalLastFocus = document.activeElement;

    const titleEl = document.createElement("h2");
    titleEl.textContent = title;

    const bodyEl = document.createElement("p");
    bodyEl.textContent = body;

    const actions = document.createElement("div");
    actions.className = "modal-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "button subtle";
    cancelBtn.textContent = cancelLabel;
    cancelBtn.addEventListener("click", () => { closeModal(); resolve(false); });

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "button " + (danger ? "danger" : "primary");
    confirmBtn.textContent = confirmLabel;
    confirmBtn.addEventListener("click", () => { closeModal(); resolve(true); });

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);

    card.appendChild(titleEl);
    card.appendChild(bodyEl);
    if (link) {
      const linkEl = document.createElement("a");
      linkEl.className = "text-link";
      linkEl.href = link.href;
      linkEl.textContent = link.label;
      if (link.download) linkEl.setAttribute("download", "");
      card.appendChild(linkEl);
    }
    card.appendChild(actions);

    modal.classList.add("is-open");
    setTimeout(() => confirmBtn.focus(), 0);
  });
}

function openTextPrompt({ title, body, placeholder = "", confirmLabel = "Save", cancelLabel = "Cancel" }) {
  return new Promise((resolve) => {
    const modal = ensureModal();
    const card = modal.querySelector("[data-modal-card]");
    card.className = "modal-card";
    modalLastFocus = document.activeElement;

    const titleEl = document.createElement("h2");
    titleEl.textContent = title;

    const bodyEl = document.createElement("p");
    bodyEl.textContent = body;

    const textarea = document.createElement("textarea");
    textarea.placeholder = placeholder;
    textarea.setAttribute("aria-label", title);

    const actions = document.createElement("div");
    actions.className = "modal-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "button subtle";
    cancelBtn.textContent = cancelLabel;
    cancelBtn.addEventListener("click", () => { closeModal(); resolve(null); });

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "button primary";
    confirmBtn.textContent = confirmLabel;
    confirmBtn.addEventListener("click", () => {
      const value = textarea.value.trim();
      closeModal();
      resolve(value || null);
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);

    card.appendChild(titleEl);
    card.appendChild(bodyEl);
    card.appendChild(textarea);
    card.appendChild(actions);

    modal.classList.add("is-open");
    setTimeout(() => textarea.focus(), 0);
  });
}

// ---------- HTTP helpers ----------
function getCookie(name) {
  const needle = `${name}=`;
  return document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(needle))
    ?.slice(needle.length) || "";
}

function csrfHeaders(method, headers = {}) {
  const upper = String(method || "GET").toUpperCase();
  if (["GET", "HEAD", "OPTIONS"].includes(upper)) return headers;
  const token = getCookie("moco_csrf");
  return token ? { ...headers, "X-CSRF-Token": token } : headers;
}

async function requestJSON(url, options = {}) {
  const method = options.method || "GET";
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...csrfHeaders(method, options.headers || {}),
    },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || data.message || "Request failed");
  return data;
}

function setButtonLoading(button, loading, loadingText) {
  if (!button) return;
  if (loading) {
    if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent;
    button.disabled = true;
    button.classList.add("is-loading");
    if (loadingText) {
      button.textContent = "";
      const spinner = document.createElement("span");
      spinner.className = "spinner";
      spinner.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      label.textContent = loadingText;
      button.appendChild(spinner);
      button.appendChild(label);
    }
  } else {
    button.disabled = false;
    button.classList.remove("is-loading");
    if (button.dataset.originalLabel) {
      button.textContent = button.dataset.originalLabel;
      delete button.dataset.originalLabel;
    }
  }
}

function setMessage(node, text, variant = "") {
  if (!node) return;
  node.textContent = text || "";
  node.classList.remove("is-error", "is-success");
  if (variant === "error") node.classList.add("is-error");
  if (variant === "success") node.classList.add("is-success");
}

function truncateFilename(name, maxLen = 48) {
  if (!name || name.length <= maxLen) return name || "";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
  const stem = ext ? name.slice(0, name.length - ext.length) : name;
  const keep = Math.max(8, maxLen - ext.length - 1);
  return stem.slice(0, keep) + "…" + ext;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
