// ---------- Edit book details (owner-only modal on book detail page) ----------
// Wires the inline modal rendered by templates/book.html when .IsOwner is true.
// Three flows the modal handles:
//   1. PATCH title/author      → /api/v1/books/{id}
//   2. PUT cover (file upload) → /api/v1/books/{id}/cover
//   3. POST regenerate cover   → /api/v1/books/{id}/cover/regenerate
// Cover preview is busted with a timestamp query so the new image shows
// immediately without waiting for a hard reload.
// Document-delegated so it works whether the modal is server-rendered into
// the page (visiting /books/{id} directly) or SPA-injected later when the
// user opens a book modal from /app or /discover. Looking up elements at
// event time means there's no stale closure reference and no need to re-run
// init after fragment injection.
(function () {
  function setMessage(modal, text, kind) {
    const el = modal?.querySelector("[data-edit-book-message]");
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("is-error", kind === "error");
    el.classList.toggle("is-success", kind === "success");
  }
  function openModal(modal) {
    modal.classList.add("is-open");
    setMessage(modal, "");
    const titleInput = modal.querySelector('input[name="title"]');
    requestAnimationFrame(() => titleInput?.focus());
  }
  function closeEditModal(modal) {
    modal.classList.remove("is-open");
    setMessage(modal, "");
  }
  function currentBookID() {
    // Prefer the URL — works for /books/{id} direct loads AND SPA-pushed
    // book modal URLs. Fall back to data-book-id on the visible card.
    const m = window.location.pathname.match(/\/books\/([A-Za-z0-9_-]+)/);
    if (m) return m[1];
    return document.querySelector("[data-book-detail]")?.closest("[data-book-id]")?.dataset?.bookId || null;
  }
  function bustCoverCache(bookID, modal) {
    const url = `/api/v1/books/${bookID}/cover?t=${Date.now()}`;
    const preview = modal.querySelector("[data-edit-book-cover-preview]");
    if (preview) preview.src = url;
    document.querySelectorAll(`.book-detail-cover img, [data-book-card-cover][data-book-id="${bookID}"] img`).forEach((img) => {
      img.src = url;
    });
  }

  document.addEventListener("click", (event) => {
    if (event.target.closest("[data-edit-book-open]")) {
      event.preventDefault();
      const modal = document.querySelector("[data-edit-book-modal]");
      if (modal) openModal(modal);
      return;
    }
    const closeBtn = event.target.closest("[data-edit-book-close]");
    if (closeBtn) {
      event.preventDefault();
      const modal = closeBtn.closest("[data-edit-book-modal]");
      if (modal) closeEditModal(modal);
      return;
    }
    // Backdrop click (the click landed on the .modal itself, not a child).
    if (event.target.matches?.("[data-edit-book-modal].is-open")) {
      closeEditModal(event.target);
      return;
    }
    const pickBtn = event.target.closest("[data-edit-book-cover-pick]");
    if (pickBtn) {
      event.preventDefault();
      pickBtn.closest("[data-edit-book-modal]")?.querySelector("[data-edit-book-cover-input]")?.click();
      return;
    }
    const regenBtn = event.target.closest("[data-edit-book-cover-regenerate]");
    if (regenBtn) {
      event.preventDefault();
      const modal = regenBtn.closest("[data-edit-book-modal]");
      const bookID = currentBookID();
      if (!modal || !bookID) return;
      setButtonLoading(regenBtn, true, "Re-rolling…");
      requestJSON(`/api/v1/books/${bookID}/cover/regenerate`, { method: "POST", body: "{}" })
        .then(() => { bustCoverCache(bookID, modal); setMessage(modal, "Generated a fresh cover.", "success"); })
        .catch((err) => setMessage(modal, err.message || "Failed to regenerate cover.", "error"))
        .finally(() => setButtonLoading(regenBtn, false));
      return;
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const modal = document.querySelector("[data-edit-book-modal].is-open");
    if (modal) closeEditModal(modal);
  });

  document.addEventListener("change", async (event) => {
    const input = event.target.closest("[data-edit-book-cover-input]");
    if (!input) return;
    const modal = input.closest("[data-edit-book-modal]");
    const bookID = currentBookID();
    if (!modal || !bookID) return;
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      setMessage(modal, "Image is too large (max 10MB).", "error");
      input.value = "";
      return;
    }
    const pickBtn = modal.querySelector("[data-edit-book-cover-pick]");
    setButtonLoading(pickBtn, true, "Uploading…");
    try {
      const fd = new FormData();
      fd.append("cover", file);
      await requestJSON(`/api/v1/books/${bookID}/cover`, { method: "PUT", body: fd });
      bustCoverCache(bookID, modal);
      setMessage(modal, "Cover updated.", "success");
    } catch (err) {
      setMessage(modal, err.message || "Failed to upload cover.", "error");
    } finally {
      setButtonLoading(pickBtn, false);
      input.value = "";
    }
  });

  document.addEventListener("submit", async (event) => {
    const form = event.target.closest("[data-edit-book-form]");
    if (!form) return;
    event.preventDefault();
    const modal = form.closest("[data-edit-book-modal]");
    const bookID = currentBookID();
    if (!modal || !bookID) return;
    const titleInput = form.querySelector('input[name="title"]');
    const authorInput = form.querySelector('input[name="author"]');
    const descriptionInput = form.querySelector('textarea[name="description"]');
    const submitBtn = form.querySelector('button[type="submit"]');
    const title = titleInput.value.trim();
    if (!title) { setMessage(modal, "Title is required.", "error"); return; }
    const description = descriptionInput?.value.trim() || "";
    setButtonLoading(submitBtn, true, "Saving…");
    try {
      const data = await requestJSON(`/api/v1/books/${bookID}`, {
        method: "PATCH",
        body: JSON.stringify({ title, author: authorInput.value.trim(), description }),
      });
      // Reflect the change on the visible card without a full reload.
      const h1 = document.querySelector(".book-detail h1");
      if (h1) h1.textContent = data.title || title;
      const authorEl = document.querySelector(".book-detail-author");
      if (authorEl) {
        const author = data.author || "";
        authorEl.textContent = author;
        authorEl.hidden = !author;
      }
      const meta = document.querySelector(".book-detail-meta");
      let descEl = document.querySelector(".book-detail-description");
      const newDesc = data.description || "";
      if (newDesc) {
        if (!descEl && meta) {
          descEl = document.createElement("p");
          descEl.className = "book-detail-description";
          const actions = meta.querySelector(".book-detail-actions");
          meta.insertBefore(descEl, actions || null);
        }
        if (descEl) descEl.textContent = newDesc;
      } else if (descEl) {
        descEl.remove();
      }
      setMessage(modal, "Saved.", "success");
      setTimeout(() => closeEditModal(modal), 600);
    } catch (err) {
      setMessage(modal, err.message || "Failed to save.", "error");
    } finally {
      setButtonLoading(submitBtn, false);
    }
  });
})();
