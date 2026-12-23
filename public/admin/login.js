import * as auth from "./amplify.js";

const RECOVERY_API = "https://xxbmakdu4d.execute-api.us-east-1.amazonaws.com/prod/admin/recovery";
const headings = {
  login: ["Sign in", "Access your administrator account."],
  first: ["Set your first password", "Replace your temporary password to finish signing in."],
  request: ["Reset your password", "Request a code using your registered administrator email."],
  code: ["Verify your email", "Enter the latest code from your email. Check spam if it hasn’t arrived."],
  reset: ["Choose a new password", "Your verification code was accepted. Set a new password to continue."],
};

const messages = {
  CodeMismatchException: "That code didn’t match. Use the latest code from your email.",
  ExpiredCodeException: "This code expired. Request a new one.",
  InvalidPasswordException: "That password doesn’t meet the account’s password rules.",
  PasswordHistoryPolicyViolationException: "Choose a password you haven’t used recently.",
  NotAuthorizedException: "Sign-in didn’t complete. Check your credentials, or sign in again to restart an expired setup.",
  TooManyRequestsException: "Too many requests. Wait a few minutes and try again.",
  LimitExceededException: "Too many attempts. Wait a few minutes and try again.",
  PasswordResetRequiredException: "This account needs a new password. Use Forgot password to continue.",
};

export function passwordsMatchPolicy(password) {
  return password.length >= 8 && /[a-z]/.test(password) && /[A-Z]/.test(password) &&
    /[0-9]/.test(password) && /[^A-Za-z0-9\s]/.test(password);
}

export function isAdministrator(session) {
  const groups = session?.tokens?.idToken?.payload?.["cognito:groups"];
  return Array.isArray(groups) && groups.includes("Admins");
}

export async function requestRecovery(action, body, fetcher = fetch) {
  let response;
  try {
    response = await fetcher(`${RECOVERY_API}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new Error("Couldn’t reach password recovery. Check your connection and try again.");
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Password recovery is temporarily unavailable. Please try again.");
  }
  if (!response.ok || !data || typeof data !== "object") {
    const error = new Error(
      data?.code === "RESET_EXPIRED" ? "Verification expired. Request a new code."
        : response.status === 400 && action === "verify" ? "That code is incorrect, expired, or no longer usable."
          : "Couldn’t complete password recovery. Try again shortly or contact an administrator.",
    );
    error.code = data?.code;
    throw error;
  }
  return data;
}

export function initializeLogin({ doc, win, sdk, recover }) {
  const $ = (id) => doc.getElementById(id);
  const views = {
    login: $("login-form"),
    first: $("first-password-form"),
    request: $("recovery-request-action"),
    code: $("recovery-code-section"),
    reset: $("recovery-password-section"),
  };
  const controls = Object.values(views).flatMap(form => Array.from(form.querySelectorAll("button")));
  controls.push($("back-to-login"));
  const durations = { codeSeconds: 300, resendSeconds: 300 };
  let stage = "login";
  let working = false;
  let timer = null;
  let recoveryEmail = "";
  let resetToken = "";
  let codeExpiresAt = 0;
  let resendAt = 0;
  let requiredAttributes = [];
  const field = {
    login: $("email"), first: $("new-password"), request: $("recovery-email"),
    code: $("recovery-code"), reset: $("recovery-new-password"),
  };

  function status(message = "", type = "") {
    $("status").textContent = message;
    $("status").className = type ? `status-${type}` : "";
    $("status").hidden = !message;
  }

  function clearTimer() {
    if (timer !== null) win.clearInterval(timer);
    timer = null;
  }

  function updateTimer() {
    if (stage !== "code") return;
    const expiry = Math.max(0, Math.ceil((codeExpiresAt - Date.now()) / 1000));
    const wait = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
    const format = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    $("otp-countdown").textContent = expiry ? `Code expires in ${format(expiry)}.` : "This code expired. Send a new code.";
    $("resend-recovery-code").disabled = working || wait > 0;
    $("resend-recovery-code").textContent = wait ? `Resend available in ${format(wait)}` : "Send a new code";
    $("continue-to-password").disabled = working || expiry === 0;
    if (!expiry && !wait) clearTimer();
  }

  function show(next, options = {}) {
    if (next !== "code") clearTimer();
    stage = next;
    for (const [name, form] of Object.entries(views)) form.hidden = name !== next;
    $("forgot-password-panel").hidden = !["request", "code", "reset"].includes(next);
    $("login-divider").hidden = next !== "login";
    $("login-security-note").hidden = next !== "login";
    [$("auth-heading").textContent, $("auth-description").textContent] = headings[next];
    status();
    if (next === "code") updateTimer();
    if (options.focus !== false) (options.focusTarget || field[next]).focus();
  }

  function clearPasswords() {
    for (const id of ["password", "new-password", "confirm-password", "recovery-new-password", "recovery-confirm-password"]) $(id).value = "";
  }

  function returnToLogin() {
    clearPasswords();
    resetToken = "";
    recoveryEmail = "";
    $("recovery-email").value = "";
    $("recovery-code").value = "";
    $("required-attributes").replaceChildren();
    requiredAttributes = [];
    show("login", { focusTarget: $("email").value ? $("password") : $("email") });
  }

  function validatePassword(password, confirmation) {
    if (!passwordsMatchPolicy(password)) {
      status("Use at least 8 characters, including uppercase and lowercase letters, a number, and a symbol.", "error");
      return false;
    }
    if (password !== confirmation) {
      status("The passwords don’t match.", "error");
      return false;
    }
    return true;
  }

  async function busy(label, run, onError) {
    if (working) return;
    working = true;
    for (const button of controls) button.disabled = true;
    status(label, "loading");
    try {
      await run();
    } catch (error) {
      if (onError) onError(error);
      else status(messages[error?.name] || "Couldn’t finish signing in. Please try again.", "error");
    } finally {
      working = false;
      for (const button of controls) button.disabled = false;
      updateTimer();
    }
  }

  async function enterDashboard(existing = false) {
    const session = await sdk.fetchAuthSession();
    if (!isAdministrator(session)) {
      await sdk.signOut().catch(() => {});
      returnToLogin();
      status("This account does not have administrator access.", "error");
      return;
    }
    status("Opening the administrator dashboard…", "success");
    if (existing) win.location.replace("/admin/dashboard/dashboard.html");
    else win.location.assign("/admin/dashboard/dashboard.html");
  }

  function setupRequiredAttributes(attributes = []) {
    const wrapper = $("required-attributes");
    wrapper.replaceChildren();
    requiredAttributes = [...new Set(attributes)].filter(key => /^[a-z][a-z0-9_:]*$/i.test(key));
    for (const [index, key] of requiredAttributes.entries()) {
      const label = doc.createElement("label");
      const input = doc.createElement("input");
      input.id = `required-attribute-${index}`;
      label.htmlFor = input.id;
      label.textContent = key === "email" ? "Email address" : key.replace(/^(custom|userAttributes):/, "").replaceAll("_", " ");
      input.type = key === "email" ? "email" : "text";
      input.required = true;
      if (key === "email") input.value = $("email").value.trim();
      wrapper.append(label, input);
    }
    wrapper.hidden = !requiredAttributes.length;
  }

  async function handleSignInResult(result) {
    if (result.isSignedIn) {
      clearPasswords();
      await enterDashboard();
      return;
    }
    if (result.nextStep?.signInStep === "CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED") {
      clearPasswords();
      setupRequiredAttributes(result.nextStep.missingAttributes);
      show("first");
      return;
    }
    if (result.nextStep?.signInStep === "RESET_PASSWORD") {
      clearPasswords();
      $("recovery-email").value = $("email").value.trim();
      show("request");
      status("Set a new password before signing in.", "info");
      return;
    }
    returnToLogin();
    status("This account requires another sign-in step. Contact your administrator for help.", "error");
  }

  async function redirectIfAdministratorSessionExists() {
    try {
      await sdk.getCurrentUser();
      await enterDashboard(true);
    } catch {
      show("login", { focus: false });
      if (new URLSearchParams(win.location.search).get("error") === "access-denied") {
        status("This account is not authorized to use the admin dashboard.", "error");
      }
    }
  }

  views.login.addEventListener("submit", (event) => {
    event.preventDefault();
    void busy("Signing in…", async () => {
      await handleSignInResult(await sdk.signIn({
        username: $("email").value.trim(),
        password: $("password").value,
      }));
    });
  });

  views.first.addEventListener("submit", (event) => {
    event.preventDefault();
    const password = $("new-password").value;
    if (!validatePassword(password, $("confirm-password").value)) return;
    const userAttributes = Object.fromEntries(requiredAttributes.map((key, index) => [
      key, $(`required-attribute-${index}`).value.trim(),
    ]));
    void busy("Setting your new password…", async () => {
      const result = await sdk.confirmSignIn({
        challengeResponse: password,
        ...(requiredAttributes.length ? { options: { userAttributes } } : {}),
      });
      await handleSignInResult(result);
    }, (error) => {
      if (["SignInException", "NotAuthorizedException"].includes(error?.name)) {
        returnToLogin();
        status("Your setup session ended. Sign in with your temporary password and try again here without reloading.", "error");
      } else status(messages[error?.name] || "Couldn’t set the password. Try again or contact your administrator.", "error");
    });
  });

  $("forgot-password-link").addEventListener("click", () => {
    $("password").value = "";
    $("recovery-email").value = $("email").value.trim();
    show("request");
  });
  for (const button of doc.querySelectorAll("[data-return-to-login]")) {
    button.addEventListener("click", returnToLogin);
  }

  const positiveSeconds = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
  const recoveryError = (error) => status(error.message || "Couldn’t complete the request.", "error");

  async function sendCode() {
    const requested = Date.now();
    const data = await recover("request", { email: recoveryEmail });
    resetToken = "";
    $("recovery-code").value = "";
    $("recovery-account").textContent = `Email: ${recoveryEmail}`;
    codeExpiresAt = requested + positiveSeconds(data.expiresIn, durations.codeSeconds) * 1000;
    resendAt = requested + positiveSeconds(data.resendAfter, durations.resendSeconds) * 1000;
    clearTimer();
    show("code");
    if (Math.max(codeExpiresAt, resendAt) > Date.now()) timer = win.setInterval(updateTimer, 1000);
    status("If that account is eligible, a verification email will arrive shortly.", "info");
  }

  views.request.addEventListener("submit", (event) => {
    event.preventDefault();
    if (working) return;
    recoveryEmail = $("recovery-email").value.trim();
    void busy("Requesting a verification code…", sendCode, recoveryError);
  });
  $("resend-recovery-code").addEventListener("click", () => {
    if (Date.now() < resendAt) return;
    void busy("Requesting a new code…", sendCode, recoveryError);
  });
  $("change-recovery-email").addEventListener("click", () => {
    if (working) return;
    $("recovery-code").value = "";
    show("request");
  });
  $("recovery-code").addEventListener("input", (event) => {
    event.target.value = event.target.value.replace(/\D/g, "").slice(0, 6);
  });
  views.code.addEventListener("submit", (event) => {
    event.preventDefault();
    const otp = $("recovery-code").value.trim();
    if (Date.now() >= codeExpiresAt || !/^\d{6}$/.test(otp)) return;
    void busy("Verifying your code…", async () => {
      const result = await recover("verify", { email: recoveryEmail, otp });
      if (typeof result.resetToken !== "string" || !result.resetToken) throw new Error("Verification didn’t finish. Request a new code.");
      resetToken = result.resetToken;
      $("recovery-code").value = "";
      show("reset");
    }, recoveryError);
  });
  views.reset.addEventListener("submit", (event) => {
    event.preventDefault();
    const password = $("recovery-new-password").value;
    if (!resetToken || !validatePassword(password, $("recovery-confirm-password").value)) return;
    void busy("Updating your password…", async () => {
      await recover("complete", { email: recoveryEmail, resetToken, newPassword: password });
      $("email").value = recoveryEmail;
      returnToLogin();
      status("Password reset. Sign in with your new password.", "success");
    }, (error) => {
      clearPasswords();
      if (error.code === "RESET_EXPIRED") {
        resetToken = "";
        show("request");
      }
      recoveryError(error);
    });
  });
  return redirectIfAdministratorSessionExists();
}

if (typeof document !== "undefined") {
  void initializeLogin({ doc: document, win: window, sdk: auth, recover: requestRecovery });
}
