// ---------- Library: tag chips on book cards ----------
async function addTagToBook(bookID, tag) {
  const cleaned = String(tag || "").trim().toLowerCase().slice(0, 32);
  if (!cleaned) return null;
  const data = await requestJSON(`/api/v1/books/${bookID}/tags`, {
    method: "POST",
    body: JSON.stringify({ tag: cleaned }),
  });
  return data.tags || [];
}

function renderTagChips(container, bookID, tags) {
  if (!container) return;
  container.querySelectorAll(".tag-chip--removable").forEach((c) => c.remove());
  const addBtn = container.querySelector("[data-add-tag]");
  (tags || []).forEach((tag) => {
    const wrap = document.createElement("span");
    wrap.className = "tag-chip tag-chip--removable";
    wrap.innerHTML =
      `<a class="tag-chip-label" href="/app?tag=${encodeURIComponent(tag)}">#${escapeHTML(tag)}</a>` +
      `<button type="button" class="tag-chip-remove" data-remove-tag="${escapeHTML(tag)}" data-book-id="${escapeHTML(bookID)}" aria-label="Remove tag ${escapeHTML(tag)} from this book" title="Remove tag">×</button>`;
    container.insertBefore(wrap, addBtn);
    attachRemoveTag(wrap.querySelector("[data-remove-tag]"));
  });
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function attachRemoveTag(button) {
  if (button.dataset.wired === "1") return;
  button.dataset.wired = "1";
  button.addEventListener("click", async () => {
    const bookID = button.dataset.bookId;
    const tag = button.dataset.removeTag;
    if (!bookID || !tag) return;
    try {
      await requestJSON(`/api/v1/books/${bookID}/tags/${encodeURIComponent(tag)}`, {
        method: "DELETE",
        body: "{}",
      });
      const chip = button.closest(".tag-chip--removable") || button;
      chip.remove();
    } catch (err) {
      toast(err.message || "Could not remove tag.", "error");
    }
  });
}

function attachAddTag(btn) {
  if (btn.dataset.wired === "1") return;
  btn.dataset.wired = "1";
  btn.addEventListener("click", async () => {
    const bookID = btn.dataset.bookId;
    if (!bookID) return;
    const value = await openTextPrompt({
      title: "Add a tag",
      body: "Tags are lowercase, up to 32 characters. Used for sorting and filtering your library.",
      placeholder: "e.g. fiction, tech, in-progress",
      confirmLabel: "Add",
    });
    if (!value) return;
    try {
      const tags = await addTagToBook(bookID, value);
      const card = btn.closest(".book-panel");
      const container = card?.querySelector("[data-book-tags]");
      renderTagChips(container, bookID, tags);
    } catch (err) {
      toast(err.message || "Could not add tag.", "error");
    }
  });
}

function attachShareBook(btn) {
  if (btn.dataset.wired === "1") return;
  btn.dataset.wired = "1";
  btn.addEventListener("click", () => openShareModal(btn.getAttribute("data-share-book")));
}

async function openShareModal(bookID) {
  if (!bookID) return;
  const modal = ensureModal();
  const card = modal.querySelector("[data-modal-card]");
  modalLastFocus = document.activeElement;
  card.innerHTML = `
    <h2>Share this book</h2>
    <p style="margin:0 0 14px;color:var(--muted);font-size:0.95rem">Anyone you share with needs a Moco account using the same email. They'll see this book in their "Shared with you" section.</p>
    <form data-share-form>
      <label style="display:block;margin-bottom:14px">
        <span style="display:block;font-size:0.85rem;color:var(--muted);margin-bottom:6px">Email address</span>
        <input type="email" name="email" autocomplete="email" required style="width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:rgba(255,255,255,0.6);color:var(--text)" />
      </label>
      <p class="form-message" data-share-message aria-live="polite"></p>
      <div class="modal-actions">
        <button type="button" class="button subtle" data-share-close>Close</button>
        <button type="submit" class="button primary">Share</button>
      </div>
    </form>
    <h3 style="font-size:0.95rem;margin:18px 0 8px">Currently shared with</h3>
    <div data-share-list><p class="form-message">Loading…</p></div>
  `;
  modal.classList.add("is-open");
  card.querySelector("input[name=email]").focus();

  const list = card.querySelector("[data-share-list]");
  const refreshList = async () => {
    try {
      const data = await requestJSON(`/api/v1/books/${bookID}/shares`);
      const items = data.items || [];
      if (items.length === 0) {
        list.innerHTML = `<p class="form-message">Not shared with anyone yet.</p>`;
        return;
      }
      list.innerHTML = `<ul style="list-style:none;padding:0;margin:0;display:grid;gap:8px">${items.map((s) => `
        <li style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;background:var(--accent-soft);border-radius:10px">
          <span>${escapeHTML(s.withUserEmail)}</span>
          <button type="button" class="text-link destructive" data-revoke="${escapeHTML(s.withUserId)}">Remove</button>
        </li>`).join("")}</ul>`;
      list.querySelectorAll("[data-revoke]").forEach((b) => {
        b.addEventListener("click", async () => {
          try {
            await requestJSON(`/api/v1/books/${bookID}/shares/${b.dataset.revoke}`, { method: "DELETE", body: "{}" });
            refreshList();
          } catch (err) {
            toast(err.message || "Could not remove.", "error");
          }
        });
      });
    } catch (err) {
      list.innerHTML = `<p class="form-message">Could not load shares.</p>`;
    }
  };
  refreshList();

  card.querySelector("[data-share-close]").addEventListener("click", closeModal);
  const form = card.querySelector("[data-share-form]");
  const message = card.querySelector("[data-share-message]");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = form.email.value.trim();
    if (!email) return;
    setMessage(message, "Sending invite…");
    try {
      await requestJSON(`/api/v1/books/${bookID}/shares`, {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      setMessage(message, `Shared with ${email}.`, "success");
      form.email.value = "";
      refreshList();
    } catch (err) {
      setMessage(message, err.message || "Could not share.", "error");
    }
  });
}

function attachWishlistToggle(btn) {
  if (btn.dataset.wired === "1") return;
  btn.dataset.wired = "1";
  btn.addEventListener("click", async () => {
    const bookID = btn.getAttribute("data-wishlist-toggle");
    if (!bookID) return;
    const onList = btn.getAttribute("data-wishlisted") === "1";
    setButtonLoading(btn, true);
    try {
      await requestJSON(`/api/v1/wishlist/${bookID}`, {
        method: onList ? "DELETE" : "POST",
        body: "{}",
      });
      const nowOnList = !onList;
      btn.setAttribute("data-wishlisted", nowOnList ? "1" : "0");
      btn.setAttribute("aria-pressed", String(nowOnList));
      btn.textContent = nowOnList ? "✓ On list" : "+ Want to read";
      toast(nowOnList ? "Added to your reading list." : "Removed from list.", "success");
    } catch (err) {
      toast(err.message || "Could not update list.", "error");
    } finally {
      setButtonLoading(btn, false);
    }
  });
}

function wireBookCardActions(scope) {
  scope.querySelectorAll("[data-delete-book]").forEach(attachDeleteBook);
  scope.querySelectorAll("[data-toggle-visibility]").forEach(attachToggleVisibility);
  scope.querySelectorAll("[data-remove-tag]").forEach(attachRemoveTag);
  scope.querySelectorAll("[data-add-tag]").forEach(attachAddTag);
  scope.querySelectorAll("[data-wishlist-toggle]").forEach(attachWishlistToggle);
  scope.querySelectorAll("[data-share-book]").forEach(attachShareBook);
}

document.querySelectorAll("[data-remove-tag]").forEach(attachRemoveTag);
document.querySelectorAll("[data-add-tag]").forEach(attachAddTag);
document.querySelectorAll("[data-wishlist-toggle]").forEach(attachWishlistToggle);
document.querySelectorAll("[data-share-book]").forEach(attachShareBook);

// ---------- Share-link button (book detail page) ----------
// Delegated on document so it survives any earlier scripting error and works
// for nodes injected later. Web Share API on supported devices (mobile share
// sheet); clipboard copy elsewhere; window.prompt as last resort.
document.addEventListener("click", async (event) => {
  const btn = event.target.closest("[data-share-button]");
  if (!btn) return;
  event.preventDefault();
  const url = btn.getAttribute("data-share-url") || window.location.href;
  const title = btn.getAttribute("data-share-title") || document.title;
  const toast = document.querySelector("[data-share-toast]");
  const showToast = (msg) => {
    if (toast) {
      toast.textContent = msg;
      toast.hidden = false;
      setTimeout(() => { toast.hidden = true; }, 2400);
    }
  };
  if (navigator.share) {
    try {
      await navigator.share({ title, url });
      return;
    } catch (_) {
      // user cancelled or share failed — fall through to copy
    }
  }
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(url);
      showToast("Link copied to clipboard.");
      return;
    } catch (_) {
      // fall through
    }
  }
  // Last-resort fallback for non-HTTPS contexts (clipboard API blocked).
  window.prompt("Copy this link:", url);
});
