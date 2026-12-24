// ---------- Upload (XHR with progress, validation) ----------
// Backoff before retry `attempt` (0-based) of an upload that lost its connection.
function uploadRetryDelayMs(attempt) {
  return [2000, 5000, 15000][attempt] ?? 30000;
}

const UPLOAD_MAX_ONLINE_FAILURES = 3;
const UPLOAD_RETRY_WINDOW_MS = 10 * 60 * 1000;

// Repeats send() while it resolves { kind: "network" }; gives up as { kind: "failed" } when retrying looks hopeless.
async function sendUploadWithRetry(send, { isOnline, waitOnline, sleep, onWaiting, now, signal }) {
  const deadline = now() + UPLOAD_RETRY_WINDOW_MS;
  let onlineFailures = 0;
  for (let attempt = 0; ; attempt++) {
    const result = await send();
    if (result.kind !== "network") return result;
    if (signal.aborted) return { kind: "aborted" };
    // Failing while the browser says it is online points at the file or the server, not the connection.
    onlineFailures = isOnline() ? onlineFailures + 1 : 0;
    if (onlineFailures >= UPLOAD_MAX_ONLINE_FAILURES) return { kind: "failed" };
    onWaiting(attempt);
    do {
      if (!isOnline()) await waitOnline(signal, deadline - now());
      if (signal.aborted) return { kind: "aborted" };
      if (now() >= deadline) return { kind: "failed" };
      await sleep(uploadRetryDelayMs(attempt), signal);
      if (signal.aborted) return { kind: "aborted" };
    } while (!isOnline());
  }
}

const uploadForm = document.querySelector("[data-upload-form]");
if (uploadForm) {
  const message = document.querySelector("[data-upload-message]");
  const submitBtn = uploadForm.querySelector('button[type="submit"]');
  const fileInput = uploadForm.querySelector('input[type="file"]');
  const allowedExt = /\.(pdf|epub|md|markdown)$/i;
  const maxBytes = 100 * 1024 * 1024;

  let progressEl = uploadForm.querySelector("[data-upload-progress]");
  if (!progressEl) {
    progressEl = document.createElement("div");
    progressEl.className = "upload-progress";
    progressEl.setAttribute("data-upload-progress", "");
    progressEl.setAttribute("role", "progressbar");
    progressEl.setAttribute("aria-valuemin", "0");
    progressEl.setAttribute("aria-valuemax", "100");
    const bar = document.createElement("div");
    bar.className = "upload-progress-bar";
    bar.setAttribute("data-upload-progress-bar", "");
    progressEl.appendChild(bar);
    submitBtn?.before(progressEl);
  }
  const progressBar = progressEl.querySelector("[data-upload-progress-bar]");

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "button subtle upload-cancel";
  cancelBtn.textContent = "Cancel upload";
  cancelBtn.hidden = true;
  submitBtn?.after(cancelBtn);

  const convertRow = uploadForm.querySelector("[data-convert-row]");
  const convertCheckbox = uploadForm.querySelector("[data-convert-checkbox]");
  const convertHint = uploadForm.querySelector("[data-convert-hint]");
  const convertDetails = uploadForm.querySelector("[data-convert-details]");
  const convertDetailsBody = uploadForm.querySelector("[data-convert-details-body]");

  // Drop zone + reveal-on-pick metadata fields
  const dropzone        = uploadForm.querySelector("[data-dropzone]");
  const dropEmpty       = uploadForm.querySelector("[data-dropzone-empty]");
  const dropFilled      = uploadForm.querySelector("[data-dropzone-filled]");
  const dropFilename    = uploadForm.querySelector("[data-dropzone-filename]");
  const dropFilesize    = uploadForm.querySelector("[data-dropzone-filesize]");
  const dropFormat      = uploadForm.querySelector("[data-dropzone-format]");
  const dropRemove      = uploadForm.querySelector("[data-dropzone-remove]");
  const metaFields      = uploadForm.querySelector("[data-upload-meta]");
  const detectedMessage = uploadForm.querySelector("[data-upload-detected]");
  const titleInput      = uploadForm.querySelector("[data-upload-title]");
  const authorInput     = uploadForm.querySelector("[data-upload-author]");
  const descInput       = uploadForm.querySelector("[data-upload-description]");
  const coverFileInput  = uploadForm.querySelector("[data-upload-cover]");
  const coverPreview    = uploadForm.querySelector("[data-cover-preview]");
  const coverPreviewImg = uploadForm.querySelector("[data-cover-preview-img]");
  // If the preview SVG fails (transient network blip, auth-cookie race
  // immediately after login, etc.) the browser would show its default
  // broken-image glyph + alt text. Swap in an inline cream placeholder
  // SVG so the preview area at least reads as "cover area" rather than
  // "something's broken." Re-enabled on every src change.
  if (coverPreviewImg) {
    const fallback = "data:image/svg+xml;utf8,"
      + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 180">'
        + '<rect width="120" height="180" fill="#ebe2cd"/>'
        + '<text x="60" y="95" font-family="serif" font-size="11" fill="#8a7a5e" text-anchor="middle">Cover preview</text>'
        + '</svg>'
      );
    coverPreviewImg.addEventListener("error", () => {
      if (coverPreviewImg.src !== fallback) coverPreviewImg.src = fallback;
    });
  }
  const coverSaltInput  = uploadForm.querySelector("[data-cover-salt-input]");
  const coverRerollBtn  = uploadForm.querySelector("[data-cover-preview-reroll]");
  const coverForceInput = uploadForm.querySelector("[data-cover-force-input]");
  const renderPdfBtn    = uploadForm.querySelector("[data-cover-render-pdf]");
  const useGeneratedBtn = uploadForm.querySelector("[data-cover-use-generated]");
  // True when the cover preview was rendered locally via PDF.js (vs.
  // server-side extraction). When true we ship the data URL as a Blob in
  // the upload's `cover` field, since the server can't re-render it
  // without mutool.
  let coverRenderedClientSide = false;
  // Tracks whether the user explicitly switched back to generated when an
  // extracted cover was available. Toggled by the two opposite buttons
  // below. Drives the hidden coverForce input which the server reads.
  let useGeneratedOverride = false;

  // Auto-generated cover preview state. The salt is what makes a re-roll
  // produce a different palette/variant; a random alphanumeric is enough
  // since it just feeds a hash. The preview <img> uses the /cover/preview
  // endpoint (no DB / storage write). When user uploads their own cover
  // file, the preview is hidden and salt is cleared so the upload handler
  // doesn't persist a generated cover.
  let coverSalt = randomShortSalt();
  function randomShortSalt() {
    return Math.random().toString(36).slice(2, 10);
  }
  // Pull static refs to the label/buttons so we can swap text + visibility
  // depending on whether we're previewing extracted vs generated.
  const coverPreviewLabel = uploadForm.querySelector(".cover-preview-label");

  // Belt-and-suspenders visibility: the [hidden] attribute alone is
  // overridden by `display: flex` on the parent, so we set inline display
  // too. Use this for any button inside .cover-preview-buttons.
  function setBtnVisible(el, visible) {
    if (!el) return;
    el.hidden = !visible;
    el.style.display = visible ? "" : "none";
  }

  function refreshCoverPreview() {
    if (!coverPreview || !coverPreviewImg || !coverSaltInput) return;
    // The user picking their own cover image overrides everything else —
    // show *their* image as the preview so they get visual confirmation
    // the file was accepted. The regenerate / first-page buttons don't
    // apply to a manually picked cover, so they're hidden here.
    const pickedCover = coverFileInput?.files?.[0];
    if (pickedCover) {
      // Revoke any prior object URL we created so we don't leak blobs as
      // the user picks different files in a row.
      if (coverPreviewImg.dataset.objectUrl) {
        URL.revokeObjectURL(coverPreviewImg.dataset.objectUrl);
        coverPreviewImg.dataset.objectUrl = "";
      }
      const url = URL.createObjectURL(pickedCover);
      coverPreviewImg.src = url;
      coverPreviewImg.dataset.objectUrl = url;
      coverSaltInput.value = "";
      if (coverForceInput) coverForceInput.value = "";
      useGeneratedOverride = false;
      if (coverPreviewLabel) {
        coverPreviewLabel.textContent = "Using the cover you uploaded.";
      }
      setBtnVisible(coverRerollBtn, false);
      setBtnVisible(renderPdfBtn, false);
      setBtnVisible(useGeneratedBtn, false);
      coverPreview.hidden = false;
      return;
    }
    // Two mutually-exclusive states drive what the preview shows:
    //   - "extracted": there's a real first-page cover (server extracted
    //     or client-rendered) and the user hasn't asked to override.
    //   - "generated": no extracted cover available, OR the user
    //     explicitly switched to a stylized generated cover.
    const showingExtracted = !!extractedCoverDataURL && !useGeneratedOverride;
    const f = fileInput?.files?.[0];
    const isPdf = !!(f && f.name.toLowerCase().endsWith(".pdf"));
    // First-page is reachable if we already extracted one OR we can render
    // a PDF page client-side. For MD/EPUB without a server-extracted cover
    // there is no first page to swap to.
    const canUseFirstPage = !!extractedCoverDataURL || isPdf;

    if (showingExtracted) {
      coverPreviewImg.src = extractedCoverDataURL;
      coverSaltInput.value = "";
      if (coverForceInput) coverForceInput.value = "";
      if (coverPreviewLabel) {
        coverPreviewLabel.textContent = coverRenderedClientSide
          ? "Using your book's first page (rendered from the PDF)."
          : "Using your book's first page.";
      }
      // Mutually exclusive: only the toggle to generated is offered here.
      setBtnVisible(coverRerollBtn, false);
      setBtnVisible(renderPdfBtn, false);
      setBtnVisible(useGeneratedBtn, true);
      coverPreview.hidden = false;
      return;
    }

    // Generated state.
    const title = (titleInput?.value || "").trim();
    if (!title) {
      coverPreview.hidden = true;
      coverSaltInput.value = "";
      return;
    }
    const ext = f ? f.name.split(".").pop().toLowerCase() : "";
    const params = new URLSearchParams({
      title,
      author: (authorInput?.value || "").trim(),
      format: ext === "markdown" ? "md" : ext,
      salt: coverSalt,
    });
    coverPreviewImg.src = `/api/v1/cover/preview?${params.toString()}`;
    coverSaltInput.value = coverSalt;
    // Tell the server to skip extraction and persist the generated SVG
    // when the user explicitly chose generated even though an extracted
    // cover is available. Otherwise (no extracted cover at all) the
    // override is unnecessary — server extraction would fail anyway.
    if (coverForceInput) coverForceInput.value = useGeneratedOverride ? "1" : "";
    if (coverPreviewLabel) {
      coverPreviewLabel.textContent = canUseFirstPage
        ? "Auto-generated from the title."
        : "Auto-generated from the title — your book doesn't have its own cover.";
    }
    // Re-roll always works in generated mode. "Use first page" appears only
    // when reachable. The "switch to generated" button is irrelevant here.
    setBtnVisible(coverRerollBtn, true);
    setBtnVisible(renderPdfBtn, canUseFirstPage);
    setBtnVisible(useGeneratedBtn, false);
    coverPreview.hidden = false;
  }

  // Switch back to generated when an extracted cover is currently shown.
  useGeneratedBtn?.addEventListener("click", () => {
    useGeneratedOverride = true;
    refreshCoverPreview();
  });
  coverRerollBtn?.addEventListener("click", () => {
    coverSalt = randomShortSalt();
    refreshCoverPreview();
  });

  // Convert a `data:<mime>;base64,<payload>` URL to a Blob without going
  // through fetch(). Our CSP's `connect-src 'self'` rejects fetch on data:
  // URLs, so the obvious one-liner fails silently. Manual decode keeps
  // the upload form working under strict CSP.
  function dataURLToBlob(dataURL) {
    const comma = dataURL.indexOf(",");
    if (comma < 0) throw new Error("malformed data URL");
    const header = dataURL.slice(0, comma);
    const payload = dataURL.slice(comma + 1);
    const mimeMatch = /^data:([^;,]+)/.exec(header);
    const mime = mimeMatch ? mimeMatch[1] : "application/octet-stream";
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  // Client-side PDF first-page render. Used when server-side extraction
  // isn't available (mutool not installed) so the user still has a way to
  // pick the actual first page as the cover. Lazy-loads PDF.js so it
  // doesn't bloat the upload form for users who don't click the button.
  async function renderPdfFirstPageDataURL(file) {
    if (!window.__mocoPdfjs) {
      const mod = await import("/static/vendor/pdf.min.mjs");
      mod.GlobalWorkerOptions.workerSrc = "/static/vendor/pdf.worker.min.mjs";
      window.__mocoPdfjs = mod;
    }
    const buf = await file.arrayBuffer();
    const pdf = await window.__mocoPdfjs.getDocument({ data: buf }).promise;
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 1.5 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    return canvas.toDataURL("image/jpeg", 0.85);
  }

  renderPdfBtn?.addEventListener("click", async () => {
    // Two cases: (a) we already have an extracted cover and the user is
    // toggling back from generated — no render needed, just flip state.
    // (b) we don't yet have one and the file is a PDF — render via PDF.js.
    if (extractedCoverDataURL) {
      useGeneratedOverride = false;
      refreshCoverPreview();
      return;
    }
    const file = fileInput?.files?.[0];
    if (!file || !file.name.toLowerCase().endsWith(".pdf")) return;
    setButtonLoading(renderPdfBtn, true, "Rendering…");
    try {
      const dataURL = await renderPdfFirstPageDataURL(file);
      extractedCoverDataURL = dataURL;
      coverRenderedClientSide = true;
      useGeneratedOverride = false;
      refreshCoverPreview();
    } catch (err) {
      setMessage(message, "Could not render the first page client-side: " + (err.message || err), "error");
    } finally {
      setButtonLoading(renderPdfBtn, false);
    }
  });
  // When the user picks their own cover file, hide the preview and drop
  // the salt so the server doesn't persist a generated SVG instead.
  coverFileInput?.addEventListener("change", refreshCoverPreview);
  // Title edits update the preview so it reflects the actual stored title.
  titleInput?.addEventListener("input", refreshCoverPreview);
  authorInput?.addEventListener("input", refreshCoverPreview);

  function updateConvertOption(file) {
    if (!convertRow) return;
    if (!file) {
      convertRow.hidden = true;
      if (convertCheckbox) convertCheckbox.checked = false;
      return;
    }
    const name = file.name.toLowerCase();
    const isPDF = name.endsWith(".pdf");
    const isMD = name.endsWith(".md") || name.endsWith(".markdown");
    if (!isPDF && !isMD) {
      convertRow.hidden = true;
      if (convertCheckbox) convertCheckbox.checked = false;
      return;
    }
    convertRow.hidden = false;
    if (convertHint) {
      convertHint.textContent = isPDF
        ? "Reflows the PDF text into an EPUB you can resize, theme, and dark-mode."
        : "Wraps the markdown into an EPUB with proper chapters and the full reading-style settings.";
    }
    // Expanded guidance only for PDF — markdown has no real trade-offs.
    // Hidden behind a <details> disclosure so the form stays compact and
    // users only see the longer text when they actively look for it.
    if (convertDetails && convertDetailsBody) {
      if (isPDF) {
        convertDetailsBody.innerHTML =
          '<p><strong>Convert when:</strong> the PDF is mostly plain text (novels, articles, simple reports). You get reflowable text, dark theme, and adjustable font size.</p>'
        + '<p><strong>Keep as PDF when:</strong> the file has columns, diagrams, code blocks, math, or rich layout (textbooks, magazines, design docs). Conversion can reflow these badly — the original layout is preserved if you skip conversion.</p>';
        convertDetails.hidden = false;
      } else {
        convertDetails.hidden = true;
        convertDetails.open = false;
      }
    }
  }

  // Tracks the in-flight inspect request so a fast file swap can cancel the
  // previous one — without this, a slow first response can land after a
  // newer file is selected and clobber its title/author fields.
  let inspectAbort = null;

  // Cover preview state. When inspect returns an extracted cover, we show
  // that as the preview (it's what'll actually be used). When not, we fall
  // back to the salt-generated SVG. The "Use generated instead" toggle lets
  // the user override extraction in favour of the SVG.
  let extractedCoverDataURL = "";

  function clearFileSelection() {
    fileInput.value = "";
    if (dropEmpty) dropEmpty.hidden = false;
    if (dropFilled) dropFilled.hidden = true;
    if (metaFields) metaFields.hidden = true;
    if (titleInput) titleInput.value = "";
    if (authorInput) authorInput.value = "";
    if (descInput) descInput.value = "";
    if (detectedMessage) detectedMessage.textContent = "";
    if (submitBtn) submitBtn.disabled = true;
    if (inspectAbort) {
      inspectAbort.abort();
      inspectAbort = null;
    }
    if (coverPreview) coverPreview.hidden = true;
    if (coverPreviewImg?.dataset.objectUrl) {
      URL.revokeObjectURL(coverPreviewImg.dataset.objectUrl);
      coverPreviewImg.dataset.objectUrl = "";
    }
    if (coverSaltInput) coverSaltInput.value = "";
    if (coverFileInput) coverFileInput.value = "";
    if (coverForceInput) coverForceInput.value = "";
    extractedCoverDataURL = "";
    coverRenderedClientSide = false;
    useGeneratedOverride = false;
    updateConvertOption(null);
  }

  function applyFile(file) {
    if (!file) { clearFileSelection(); return; }
    if (!allowedExt.test(file.name)) {
      setMessage(message, "Only .pdf, .epub, and .md files are supported.", "error");
      clearFileSelection();
      return;
    }
    if (file.size > maxBytes) {
      setMessage(message, `File is too large (max ${Math.round(maxBytes / 1024 / 1024)}MB).`, "error");
      clearFileSelection();
      return;
    }

    // Sync into the actual file input via DataTransfer so form submit picks it up.
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;

    if (dropEmpty) dropEmpty.hidden = true;
    if (dropFilled) dropFilled.hidden = false;
    if (dropFilename) dropFilename.textContent = file.name;
    if (dropFilesize) dropFilesize.textContent = formatBytes(file.size);
    if (dropFormat) {
      const ext = file.name.split(".").pop().toUpperCase();
      dropFormat.textContent = ext === "MARKDOWN" ? "MD" : ext;
    }
    if (metaFields) metaFields.hidden = false;
    if (submitBtn) submitBtn.disabled = false;
    setMessage(message, "");
    updateConvertOption(file);

    // Inspect the file to auto-fill title and author.
    inspectFile(file);
  }

  async function inspectFile(file) {
    if (inspectAbort) inspectAbort.abort();
    const ctrl = new AbortController();
    inspectAbort = ctrl;
    if (detectedMessage) detectedMessage.textContent = "Detecting title and author…";
    try {
      const fd = new FormData();
      fd.append("file", file);
      const csrf = getCookie("moco_csrf");
      const res = await fetch("/api/v1/books/inspect", {
        method: "POST",
        body: fd,
        headers: csrf ? { "X-CSRF-Token": csrf } : {},
        credentials: "same-origin",
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error("inspect failed");
      const data = await res.json();
      if (ctrl.signal.aborted) return;
      if (titleInput && !titleInput.value) titleInput.value = data.title || "";
      if (authorInput && !authorInput.value) authorInput.value = data.author || "";
      if (descInput && !descInput.value) descInput.value = data.description || "";
      if (detectedMessage) {
        const detected = [];
        if (data.title) detected.push("title");
        if (data.author) detected.push("author");
        detectedMessage.textContent = detected.length
          ? `Detected ${detected.join(" and ")} from the file — edit if needed.`
          : "We couldn't detect a title — please add one.";
      }
      // Stash the extracted cover (if any) on the form module's state so the
      // preview can show what'll actually be used — we previously always
      // showed the generated SVG even when extraction would win.
      extractedCoverDataURL = data.extractedCover || "";
      // Reset all per-file state — a new file shouldn't inherit choices
      // made for the previous one.
      coverRenderedClientSide = false;
      useGeneratedOverride = false;
      refreshCoverPreview();
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (detectedMessage) {
        detectedMessage.textContent = "Could not auto-detect details — please fill them in.";
      }
      if (titleInput && !titleInput.value) {
        // Fallback: derive from filename
        titleInput.value = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ");
      }
      refreshCoverPreview();
    } finally {
      if (inspectAbort === ctrl) inspectAbort = null;
    }
  }

  fileInput?.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    applyFile(file || null);
  });

  dropRemove?.addEventListener("click", (event) => {
    event.preventDefault();
    clearFileSelection();
  });

  if (dropzone) {
    // Click anywhere on the dropzone opens the file picker. Bound on the
    // parent (not dropzone-empty, which is pointer-events:none) and not the
    // absolutely-positioned input overlay because some browsers — notably
    // Safari/iOS — treat the native file input's clickable area as the
    // small button widget rather than the full CSS box, so clicks near the
    // edges of the overlay would silently miss.
    dropzone.addEventListener("click", (e) => {
      if (e.target.closest("[data-dropzone-remove]")) return; // Remove handles its own click
      if (e.target === fileInput) return; // native input click already opens picker
      if (dropFilled && !dropFilled.hidden) return; // already have a file, ignore stray clicks
      e.preventDefault();
      fileInput.click();
    });
    dropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        if (dropFilled?.hidden !== false) {
          e.preventDefault();
          fileInput.click();
        }
      }
    });
    ["dragenter", "dragover"].forEach((ev) => {
      dropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.add("is-dragging");
      });
    });
    ["dragleave", "drop"].forEach((ev) => {
      dropzone.addEventListener(ev, (e) => {
        if (ev === "dragleave" && dropzone.contains(e.relatedTarget)) return;
        dropzone.classList.remove("is-dragging");
      });
    });
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      const file = e.dataTransfer?.files?.[0];
      if (file) applyFile(file);
    });
  }

  uploadForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const file = fileInput?.files?.[0];
    if (!file) {
      setMessage(message, "Pick a file first.", "error");
      return;
    }

    setMessage(message, "Uploading…");
    setButtonLoading(submitBtn, true, "Uploading…");
    progressEl.classList.add("is-active");
    progressBar.style.width = "0%";

    // If the user picked "Use book's first page" via PDF.js client-side
    // render AND hasn't switched back to generated, turn the data URL into
    // a Blob and slot it into the form's `cover` field. Server treats it
    // the same as a manually uploaded image. Skipped if the user uploaded
    // their own cover (that wins outright) or if they explicitly chose to
    // use a generated cover (coverForce=1 will tell the server to skip).
    const formData = new FormData(uploadForm);
    const wantClientRendered =
      coverRenderedClientSide &&
      extractedCoverDataURL &&
      !useGeneratedOverride &&
      !coverFileInput?.files?.[0];
    if (wantClientRendered) {
      try {
        // Decode in-place rather than `fetch(dataURL)` — fetch on a data:
        // URL is blocked by our `connect-src 'self'` CSP, so the fetch
        // path silently swallows the cover and we fall back to the
        // generated SVG. atob + Uint8Array is CSP-safe.
        const blob = dataURLToBlob(extractedCoverDataURL);
        formData.set("cover", blob, "cover.jpg");
      } catch (err) {
        console.warn("Failed to attach client-rendered cover:", err);
      }
    }

    const uploadKey = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const controller = new AbortController();
    let currentXhr = null;
    const sendOnce = () => new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      currentXhr = xhr;
      const onOffline = () => setMessage(message, "Waiting for connection…");
      window.addEventListener("offline", onOffline);
      const finish = (result) => {
        window.removeEventListener("offline", onOffline);
        currentXhr = null;
        resolve(result);
      };
      xhr.open("POST", "/api/v1/books/upload");
      xhr.responseType = "json";
      const csrf = getCookie("moco_csrf");
      if (csrf) xhr.setRequestHeader("X-CSRF-Token", csrf);
      xhr.setRequestHeader("Idempotency-Key", uploadKey);
      xhr.upload.addEventListener("progress", (e) => {
        if (e.lengthComputable) {
          const pct = (e.loaded / e.total) * 100;
          progressBar.style.width = `${pct}%`;
          progressEl.setAttribute("aria-valuenow", String(Math.round(pct)));
          setMessage(message, `Uploading ${Math.round(pct)}%…`);
        }
      });
      xhr.upload.addEventListener("load", () => {
        // Upload finished; if conversion is requested the server may take a few
        // seconds to extract text and rebuild the EPUB. Tell the user.
        if (convertCheckbox?.checked) {
          setMessage(message, "Converting to EPUB… this can take a few seconds for large books.");
        } else {
          setMessage(message, "Saving…");
        }
      });
      xhr.addEventListener("load", () => finish({ kind: "response", status: xhr.status, data: xhr.response || {} }));
      xhr.addEventListener("error", () => finish({ kind: "network" }));
      xhr.addEventListener("abort", () => finish({ kind: "aborted" }));
      xhr.send(formData);
    });

    const cancel = () => {
      controller.abort();
      currentXhr?.abort();
    };
    const warnBeforeLeave = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    cancelBtn.hidden = false;
    cancelBtn.addEventListener("click", cancel);
    window.addEventListener("beforeunload", warnBeforeLeave);

    const result = await sendUploadWithRetry(sendOnce, {
      isOnline: () => navigator.onLine,
      waitOnline: (signal, ms) => new Promise((resolve) => {
        setTimeout(resolve, ms);
        window.addEventListener("online", resolve, { once: true });
        signal.addEventListener("abort", resolve, { once: true });
      }),
      sleep: (ms, signal) => new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      }),
      onWaiting: () => setMessage(message, "Waiting for connection…"),
      now: () => Date.now(),
      signal: controller.signal,
    });

    window.removeEventListener("beforeunload", warnBeforeLeave);
    cancelBtn.removeEventListener("click", cancel);
    cancelBtn.hidden = true;

    if (result.kind === "aborted") {
      progressEl.classList.remove("is-active");
      setButtonLoading(submitBtn, false);
      setMessage(message, "Upload cancelled.", "error");
      return;
    }
    if (result.kind === "failed") {
      progressEl.classList.remove("is-active");
      setButtonLoading(submitBtn, false);
      setMessage(message, "Upload failed. Pick the file again.", "error");
      toast("Upload failed. Pick the file again.", "error");
      return;
    }
    const ok = result.status >= 200 && result.status < 300;
    if (ok) {
      progressBar.style.width = "100%";
      setMessage(message, "Uploaded. Refreshing library…", "success");
      toast("Book added to your library.", "success");
      setTimeout(() => window.location.reload(), 400);
    } else {
      progressEl.classList.remove("is-active");
      setButtonLoading(submitBtn, false);
      const error = result.data.error || "Upload failed.";
      setMessage(message, error, "error");
      toast(error, "error");
    }
  });
}
