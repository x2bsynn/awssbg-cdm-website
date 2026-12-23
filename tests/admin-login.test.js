"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function loadLogin() {
  const source = fs.readFileSync(path.join(__dirname, "../public/admin/login.js"), "utf8")
    .replace('import * as auth from "./amplify.js";', "const auth = {};");
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

function makeElement(id = "") {
  return {
    id, value: "", hidden: true, disabled: false, callbacks: {}, children: [],
    addEventListener(name, callback) { this.callbacks[name] = callback; },
    querySelectorAll() { return []; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    focus() {},
    async trigger(name) {
      this.callbacks[name]({ preventDefault() {}, target: this });
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}
function fakeBrowser() {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const routes = [];
  return {
    get, routes,
    doc: { getElementById: get, createElement: () => makeElement(), querySelectorAll: () => [] },
    win: {
      location: { search: "", replace: route => routes.push(route), assign: route => routes.push(route) },
      setInterval: () => 10, clearInterval() {},
    },
  };
}

const noSession = async () => { throw new Error("No current session"); };
const adminSession = { tokens: { idToken: { payload: { "cognito:groups": ["Admins"] } } } };

test("fresh private-window equivalent follows Cognito new password and missing attributes", async () => {
  const { initializeLogin } = await loadLogin();
  const { get, routes, ...browser } = fakeBrowser();
  let answer;
  await initializeLogin({ ...browser, sdk: {
    getCurrentUser: noSession,
    signIn: async ({ username, password }) => {
      assert.equal(username, "admin@example.org");
      assert.equal(password, "Temporary1!");
      return { isSignedIn: false, nextStep: { signInStep: "CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED", missingAttributes: ["name"] } };
    },
    confirmSignIn: async (value) => { answer = value; return { isSignedIn: true }; },
    fetchAuthSession: async () => adminSession,
  } });
  assert.equal(get("login-form").hidden, false);
  get("email").value = "admin@example.org";
  get("password").value = "Temporary1!";
  await get("login-form").trigger("submit");
  assert.equal(get("first-password-form").hidden, false);
  assert.equal(get("password").value, "");
  get("new-password").value = "Permanent1!";
  get("confirm-password").value = "Permanent1!";
  get("required-attribute-0").value = "Admin User";
  await get("first-password-form").trigger("submit");
  assert.deepEqual(answer, { challengeResponse: "Permanent1!", options: { userAttributes: { name: "Admin User" } } });
  assert.deepEqual(routes, ["/admin/dashboard/dashboard.html"]);
  assert.equal(get("new-password").value, "");
});

test("non-admin sessions are cleared and never redirected to the dashboard", async () => {
  const { initializeLogin } = await loadLogin();
  const { get, routes, ...browser } = fakeBrowser();
  let signedOut = false;
  await initializeLogin({ ...browser, sdk: {
    getCurrentUser: async () => ({}),
    fetchAuthSession: async () => ({ tokens: { idToken: { payload: {} } } }),
    signOut: async () => { signedOut = true; },
  } });
  assert.equal(signedOut, true);
  assert.deepEqual(routes, []);
  assert.match(get("status").textContent, /does not have administrator access/);
});

test("recovery preserves submitted identity, handles invalid code, and clears the password on completion", async () => {
  const { initializeLogin } = await loadLogin();
  const { get, ...browser } = fakeBrowser();
  const calls = [];
  await initializeLogin({ ...browser, sdk: { getCurrentUser: noSession }, recover: async (action, data) => {
    calls.push([action, data]);
    if (action === "request") return { expiresIn: 300, resendAfter: 60 };
    if (action === "verify" && data.otp === "000000") throw new Error("Incorrect code.");
    if (action === "verify") return { resetToken: "opaque-mocked-token" };
    return {};
  } });
  get("email").value = "admin@example.org";
  await get("forgot-password-link").trigger("click");
  await get("recovery-request-action").trigger("submit");
  assert.equal(get("recovery-code-section").hidden, false);
  assert.match(get("otp-countdown").textContent, /expires in/);
  assert.match(get("resend-recovery-code").textContent, /Resend available in/);
  get("recovery-code").value = "000000";
  await get("recovery-code-section").trigger("submit");
  assert.match(get("status").textContent, /Incorrect code/);
  get("recovery-code").value = "012345";
  await get("recovery-code-section").trigger("submit");
  assert.equal(get("recovery-password-section").hidden, false);
  get("recovery-email").value = "different@example.org";
  get("recovery-new-password").value = "Permanent1!";
  get("recovery-confirm-password").value = "Permanent1!";
  await get("recovery-password-section").trigger("submit");
  assert.equal(get("login-form").hidden, false);
  assert.equal(get("recovery-new-password").value, "");
  assert.equal(calls.at(-1)[1].email, "admin@example.org");
  assert.equal(calls.at(-1)[1].resetToken, "opaque-mocked-token");
  assert.match(get("status").textContent, /Password reset/);
});
