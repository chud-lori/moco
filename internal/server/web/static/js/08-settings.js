// ---------- Settings page: profile, password, delete-account ----------
const accountForm = document.querySelector("[data-account-form]");
if (accountForm) {
  const message = accountForm.querySelector("[data-account-message]");
  const submit = accountForm.querySelector('button[type="submit"]');
  accountForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(accountForm);
    const name = String(data.get("displayName") || "").trim();
    if (!name) { setMessage(message, "Display name is required.", "error"); return; }
    const anonymousOwner = data.get("anonymousOwner") === "1";
    setButtonLoading(submit, true, "Saving…");
    try {
      await requestJSON("/api/v1/auth/me", {
        method: "PUT",
        body: JSON.stringify({ displayName: name, anonymousOwner }),
      });
      setMessage(message, "Saved.", "success");
      toast("Profile updated.", "success");
      // Reflect new display name in the topbar without a reload
      const chip = document.querySelector(".session-chip");
      if (chip) chip.textContent = name;
    } catch (err) {
      setMessage(message, err.message || "Could not save.", "error");
    } finally {
      setButtonLoading(submit, false);
    }
  });
}

const passwordForm = document.querySelector("[data-password-form]");
if (passwordForm) {
  const message = passwordForm.querySelector("[data-password-message]");
  const submit = passwordForm.querySelector('button[type="submit"]');
  passwordForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(passwordForm);
    const cur = String(data.get("currentPassword") || "");
    const nxt = String(data.get("newPassword") || "");
    if (nxt.length < 10) { setMessage(message, "New password must be at least 10 characters.", "error"); return; }
    if (cur === nxt)     { setMessage(message, "New password must differ from the current one.", "error"); return; }
    setButtonLoading(submit, true, "Changing…");
    try {
      await requestJSON("/api/v1/auth/password", {
        method: "PUT",
        body: JSON.stringify({ currentPassword: cur, newPassword: nxt }),
      });
      setMessage(message, "Password changed.", "success");
      toast("Password updated.", "success");
      passwordForm.reset();
    } catch (err) {
      setMessage(message, err.message || "Could not change password.", "error");
    } finally {
      setButtonLoading(submit, false);
    }
  });
  // Show/hide toggles for both fields
  passwordForm.querySelectorAll("[data-toggle-password]").forEach((btn) => {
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

// "Set a password" form — rendered only for Google-only accounts (no
// current password to verify). The endpoint refuses if the account
// already has a password set, so this can't be misused to bypass
// change-password's currentPassword check.
const setPasswordForm = document.querySelector("[data-set-password-form]");
if (setPasswordForm) {
  const message = setPasswordForm.querySelector("[data-set-password-message]");
  const submit = setPasswordForm.querySelector('button[type="submit"]');
  setPasswordForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const nxt = String(new FormData(setPasswordForm).get("newPassword") || "");
    if (nxt.length < 10) { setMessage(message, "Password must be at least 10 characters.", "error"); return; }
    setButtonLoading(submit, true, "Setting…");
    try {
      await requestJSON("/api/v1/auth/password/set", {
        method: "POST",
        body: JSON.stringify({ newPassword: nxt }),
      });
      setMessage(message, "Password set.", "success");
      toast("Password set. You can now sign in with email + password too.", "success");
      // Reload so the form flips to the change-password variant for the
      // next visit / refresh (HasPassword is now true).
      setTimeout(() => window.location.reload(), 800);
    } catch (err) {
      setMessage(message, err.message || "Could not set password.", "error");
    } finally {
      setButtonLoading(submit, false);
    }
  });
  setPasswordForm.querySelectorAll("[data-toggle-password]").forEach((btn) => {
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

const deleteAccountForm = document.querySelector("[data-delete-account-form]");
if (deleteAccountForm) {
  const message = deleteAccountForm.querySelector("[data-delete-account-message]");
  const submit = deleteAccountForm.querySelector('button[type="submit"]');
  deleteAccountForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const confirmed = await openConfirm({
      title: "Delete your account?",
      body: "This permanently removes your account, all uploaded books, highlights, bookmarks, and tags. This cannot be undone.",
      confirmLabel: "Delete account",
      danger: true,
      link: { href: "/api/v1/me/export", label: "Download your data first", download: true },
    });
    if (!confirmed) return;
    const data = new FormData(deleteAccountForm);
    // Google-only accounts don't have a password field — the template
    // renders an email-echo input instead. Send whichever the server
    // expects; HasPassword on the server still branches on truth.
    const payload =
      deleteAccountForm.dataset.hasPassword === "1"
        ? { password: String(data.get("password") || "") }
        : { confirm_email: String(data.get("confirm_email") || "") };
    setButtonLoading(submit, true, "Deleting…");
    try {
      await requestJSON("/api/v1/auth/me", { method: "DELETE", body: JSON.stringify(payload) });
      await clearOfflineReading();
      window.location.href = "/";
    } catch (err) {
      setMessage(message, err.message || "Could not delete account.", "error");
      setButtonLoading(submit, false);
    }
  });
  deleteAccountForm.querySelectorAll("[data-toggle-password]").forEach((btn) => {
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
