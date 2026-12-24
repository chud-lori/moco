// ---------- Reset password page (link printed by `moco reset-password`) ----------
const resetPasswordForm = document.querySelector("[data-reset-password-form]");
if (resetPasswordForm) {
  const message = resetPasswordForm.querySelector("[data-reset-password-message]");
  const submit = resetPasswordForm.querySelector('button[type="submit"]');
  resetPasswordForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const nxt = String(new FormData(resetPasswordForm).get("newPassword") || "");
    if (nxt.length < 10) { setMessage(message, "Password must be at least 10 characters.", "error"); return; }
    const token = new URLSearchParams(window.location.search).get("token") || "";
    setButtonLoading(submit, true, "Saving…");
    try {
      await requestJSON("/api/v1/auth/password/reset", {
        method: "POST",
        body: JSON.stringify({ token, newPassword: nxt }),
      });
      setMessage(message, "Password changed. Taking you to sign in…", "success");
      setTimeout(() => window.location.replace("/login"), 800);
    } catch (err) {
      setMessage(message, err.message || "Could not reset password.", "error");
      setButtonLoading(submit, false);
    }
  });
  resetPasswordForm.querySelectorAll("[data-toggle-password]").forEach((btn) => {
    const input = btn.parentElement?.querySelector('input[type="password"], input[type="text"]');
    btn.addEventListener("click", () => {
      if (!input) return;
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      btn.textContent = showing ? "Show" : "Hide";
      btn.setAttribute("aria-pressed", String(!showing));
    });
  });
}
