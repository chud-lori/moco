// ---------- Auth form ----------
const authForm = document.querySelector("[data-auth-form]");
if (authForm) {
  const message = document.querySelector("[data-form-message]");
  if (message) {
    message.setAttribute("aria-live", "polite");
    if (!message.id) message.id = "auth-form-message";
    authForm.querySelectorAll("input").forEach((input) => {
      input.setAttribute("aria-describedby", message.id);
    });
  }

  const submitBtn = authForm.querySelector('button[type="submit"]');

  // Show/hide password toggle
  authForm.querySelectorAll("[data-toggle-password]").forEach((btn) => {
    const input = btn.parentElement?.querySelector('input[type="password"], input[type="text"]');
    btn.addEventListener("click", () => {
      if (!input) return;
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      btn.textContent = showing ? "Show" : "Hide";
      btn.setAttribute("aria-pressed", String(!showing));
      btn.setAttribute("aria-label", showing ? "Show password" : "Hide password");
    });
  });

  authForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(authForm);
    const email = String(formData.get("email") || "").trim();
    const password = String(formData.get("password") || "");

    authForm.querySelectorAll("input").forEach((i) => i.removeAttribute("aria-invalid"));
    if (!email) {
      setMessage(message, "Email is required.", "error");
      authForm.querySelector('input[name="email"]')?.setAttribute("aria-invalid", "true");
      return;
    }
    if (password.length < 10) {
      setMessage(message, "Password must be at least 10 characters.", "error");
      authForm.querySelector('input[name="password"]')?.setAttribute("aria-invalid", "true");
      return;
    }

    setMessage(message, "Working…");
    setButtonLoading(submitBtn, true, "Working…");
    try {
      const data = await requestJSON(`/api/v1/auth/${authForm.dataset.mode}`, {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      await switchOfflineReadingUser(data.user?.id || "");
      window.location.href = "/app";
    } catch (error) {
      setMessage(message, error.message || "Something went wrong.", "error");
      setButtonLoading(submitBtn, false);
    }
  });

  authForm.querySelectorAll("input").forEach((input) => {
    input.addEventListener("input", () => {
      input.removeAttribute("aria-invalid");
      if (message && message.classList.contains("is-error")) setMessage(message, "");
    });
  });
}

// ---------- Logout ----------
// Delegated on document so the listener survives SPA topbar swaps. The
// landing page's custom topbar gets replaced with the primary_topbar
// after login → /app, and a directly-bound listener on the original
// element wouldn't carry over to the new button.
document.addEventListener("click", async (event) => {
  const btn = event.target.closest("[data-logout-button]");
  if (!btn) return;
  setButtonLoading(btn, true, "Signing out…");
  try {
    await requestJSON("/api/v1/auth/logout", { method: "POST", body: "{}" });
    await clearOfflineReading();
    window.location.href = "/";
  } catch (error) {
    setButtonLoading(btn, false);
    toast(error.message || "Logout failed.", "error");
  }
});
