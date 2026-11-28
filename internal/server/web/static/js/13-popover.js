// ---------- Selection popover (shared by EPUB + Markdown readers) ----------
// One instance is built lazily and reused. Helpers below handle positioning,
// color selection, and click-to-highlight binding for whichever reader is live.
// `var` (not `let`) because the MD reader block above calls
// ensureSelectionPopover() at module-execution time — earlier than this
// line. A `let` here would still be in its temporal dead zone at that
// point and the read at line 3975 (a few lines down) would throw.
var __mocoPopoverActiveColor = "amber";
window.__mocoActiveHighlightColor = () => __mocoPopoverActiveColor;

function ensureSelectionPopover() {
  let popover = document.querySelector(".selection-popover");
  if (popover) return popover;

  popover = document.createElement("div");
  popover.className = "selection-popover";
  popover.setAttribute("role", "menu");

  const btn = document.createElement("button");
  btn.type = "button";
  btn.dataset.popoverAction = "highlight";
  const swatch = document.createElement("span");
  swatch.className = "swatch";
  const label = document.createElement("span");
  label.textContent = "Highlight";
  btn.appendChild(swatch);
  btn.appendChild(label);
  popover.appendChild(btn);

  const colorRow = document.createElement("div");
  colorRow.className = "popover-colors";
  ["amber", "sage", "rose"].forEach((c) => {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = `swatch swatch-${c}`;
    dot.dataset.color = c;
    dot.setAttribute("aria-label", `Highlight ${c}`);
    if (c === __mocoPopoverActiveColor) dot.setAttribute("aria-pressed", "true");
    dot.addEventListener("click", (e) => {
      e.stopPropagation();
      __mocoPopoverActiveColor = dot.dataset.color;
      colorRow.querySelectorAll(".swatch").forEach((d) => {
        d.setAttribute("aria-pressed", String(d === dot));
      });
    });
    colorRow.appendChild(dot);
  });
  popover.appendChild(colorRow);

  document.body.appendChild(popover);

  // Outside-click + global resets
  document.addEventListener("pointerdown", (event) => {
    if (popover.contains(event.target)) return;
    hideSelectionPopover();
  });
  window.addEventListener("resize", hideSelectionPopover);
  window.addEventListener("scroll", hideSelectionPopover, true);

  return popover;
}

function hideSelectionPopover() {
  const popover = document.querySelector(".selection-popover");
  if (popover) popover.classList.remove("is-open");
}

function showSelectionPopoverNear(rect, frameOffset = { left: 0, top: 0 }) {
  const popover = ensureSelectionPopover();
  const x = frameOffset.left + (rect.left + rect.right) / 2;
  let y = frameOffset.top + rect.top - 50;
  if (y < 12) y = frameOffset.top + rect.bottom + 14; // flip below if too close to top

  popover.style.visibility = "hidden";
  popover.classList.add("is-open");
  const popoverWidth = popover.offsetWidth;
  const left = Math.max(8, Math.min(window.innerWidth - popoverWidth - 8, x - popoverWidth / 2));
  popover.style.left = `${left}px`;
  popover.style.top = `${y}px`;
  popover.style.visibility = "";
}

function attachPopoverHighlight(handler) {
  const popover = ensureSelectionPopover();
  const btn = popover.querySelector('[data-popover-action="highlight"]');
  if (!btn) return;
  // Replace the node to clear any prior listener — readers re-bind on init.
  const fresh = btn.cloneNode(true);
  btn.replaceWith(fresh);
  fresh.addEventListener("click", (event) => {
    event.preventDefault();
    handler();
  });
}
