// ---------- Delete book ----------
function attachDeleteBook(button) {
  if (button.dataset.wired === "1") return;
  button.dataset.wired = "1";
  button.addEventListener("click", async () => {
    const bookID = button.getAttribute("data-delete-book");
    if (!bookID) return;
    const confirmed = await openConfirm({
      title: "Remove this book?",
      body: "This permanently deletes the file, your highlights, and reading progress.",
      confirmLabel: "Remove",
      danger: true,
    });
    if (!confirmed) return;
    setButtonLoading(button, true, "Removing…");
    try {
      await requestJSON(`/api/v1/books/${bookID}`, { method: "DELETE", body: "{}" });
      toast("Book removed.", "success");
      window.location.reload();
    } catch (error) {
      setButtonLoading(button, false);
      toast(error.message || "Could not remove book.", "error");
    }
  });
}
document.querySelectorAll("[data-delete-book]").forEach(attachDeleteBook);

// ---------- Toggle visibility ----------
function attachToggleVisibility(button) {
  if (button.dataset.wired === "1") return;
  button.dataset.wired = "1";
  button.addEventListener("click", async () => {
    const bookID = button.getAttribute("data-toggle-visibility");
    const visibility = button.getAttribute("data-next-visibility");
    if (!bookID || !visibility) return;
    const goingPublic = visibility === "public";
    const confirmed = await openConfirm({
      title: goingPublic ? "Publish to the public shelf?" : "Make this book private?",
      body: goingPublic
        ? "Anyone with the link will be able to read this book."
        : "It will only be visible to you.",
      confirmLabel: goingPublic ? "Publish" : "Make private",
    });
    if (!confirmed) return;
    setButtonLoading(button, true, "Updating…");
    try {
      await requestJSON(`/api/v1/books/${bookID}/visibility`, {
        method: "PUT",
        body: JSON.stringify({ visibility }),
      });
      toast(goingPublic ? "Now public." : "Now private.", "success");
      window.location.reload();
    } catch (error) {
      setButtonLoading(button, false);
      toast(error.message || "Could not update visibility.", "error");
    }
  });
}
document.querySelectorAll("[data-toggle-visibility]").forEach(attachToggleVisibility);

// ---------- Highlight delete ----------
function attachHighlightDelete(button) {
  if (!button) return;
  button.addEventListener("click", async () => {
    const id = button.getAttribute("data-delete-highlight");
    if (!id) return;
    const confirmed = await openConfirm({
      title: "Delete this highlight?",
      body: "You can re-highlight the same passage later.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await requestJSON(`/api/v1/highlights/${id}`, { method: "DELETE", body: "{}" });
      if (window.__mocoReaderState?.removeHighlight) window.__mocoReaderState.removeHighlight(id);
      // Also strip the EPUB visual overlay if this is an EPUB
      if (window.__mocoEpubAnnotations?.remove) window.__mocoEpubAnnotations.remove(id);
      button.closest(".note-card")?.remove();
      if (window.__mocoReaderState?.ensureHighlightListState) window.__mocoReaderState.ensureHighlightListState();
      toast("Highlight deleted.", "success");
    } catch (error) {
      toast(error.message || "Could not delete highlight.", "error");
    }
  });
}
document.querySelectorAll("[data-delete-highlight]").forEach(attachHighlightDelete);
