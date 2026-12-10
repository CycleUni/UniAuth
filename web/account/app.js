// Shared by every page: API calls, config, translations, Turnstile, Google/Apple buttons, WebAuthn. No inline script, no dependencies.
const API = "/account/api";

const T = {
  "zh-TW": {
    email: "Email",
    password: "密碼",
    newPassword: "新密碼（至少 8 字元）",
    currentPassword: "目前密碼",
    displayName: "顯示名稱",
    signIn: "登入",
    register: "註冊",
    forgot: "忘記密碼",
    send: "送出",
    save: "儲存",
    cancel: "取消",
    close: "關閉",
    confirm: "確認",
    remove: "移除",
    add: "新增",
    or: "或",
    passkey: "使用 passkey 登入",
    school: "使用學校帳號",
    google: "使用 Google 登入",
    apple: "使用 Apple 登入",
    errConsentRequired: "請勾選並同意所有條款。",
    errInvalidCredentials: "Email 或密碼不正確。",
    errThrottled: "嘗試次數過多，請稍後再試。",
    errTurnstileFailed: "人機驗證未通過，請重試。",
    errAccountDisabled: "這個帳號已被停用。",
    errSecondFactorRequired:
      "這個帳號需要 passkey 驗證，請改用密碼登入後依指示操作。",
    errSchoolSsoFailed: "學校登入失敗，請重試。",
    errSchoolSsoUnavailable: "這所學校尚未開放登入。",
    errSchoolSsoNoEmail: "學校沒有提供 Email，無法登入。",
    errTokenInvalid: "連結已失效或已使用過。",
    errIdTokenInvalid: "第三方登入驗證失敗。",
    errEmailUnverified: "第三方帳號的 Email 尚未驗證。",
    errValidation: "輸入的內容不正確。",
    errInvalidRedirect: "這個登入要求無效。",
    errUnavailable: "服務暫時無法使用。",
    errForbidden: "你沒有權限執行這個操作。",
    errNotFound: "找不到這個項目。",
    errInvalidCode: "授權碼無效或已過期。",
    errPasswordNotSet: "這個帳號尚未設定密碼。",
    errIdentityTaken: "這個登入方式已屬於另一個帳號。",
    errLastSignInMethod: "不能移除最後一種登入方式。",
    errUsernameTaken: "這個使用者名稱已被使用。",
    errUsernameReserved: "這個使用者名稱不能使用。",
    errUsernameCooldown: "使用者名稱更換太頻繁，請稍後再試。",
    errRecentSignInRequired: "請先重新驗證身分。",
    errGoogleAccountMismatch: "這個 Email 已綁定另一個 Google 帳號。",
    errAppleAccountMismatch: "這個 Email 已綁定另一個 Apple 帳號。",
    errPasskeyFailed: "Passkey 驗證失敗。",
    errPasskeyNeeded: "請先新增至少一把 passkey。",
    errPasskeyLimit: "Passkey 已達上限。",
    errEmailTaken: "這個 Email 已被使用。",
    errConflict: "目前無法完成這個操作。",
    errInternal: "發生錯誤，請稍後再試。",
    pending: "如果資料正確，我們已寄出信件，請查看信箱。",
    done: "完成。",
    signedOut: "已登出。",
    terms: "我已閱讀並同意",
    readTerms: "服務條款",
    readPrivacy: "隱私權聲明",
    allow: "同意並繼續",
    continueAs: "繼續",
    working: "處理中…",
    reauthTitle: "請再次輸入密碼確認身分",
    checkEmail: "請查看信箱",
  },
  en: {
    email: "Email",
    password: "Password",
    newPassword: "New password (8+ characters)",
    currentPassword: "Current password",
    displayName: "Display name",
    signIn: "Sign in",
    register: "Create account",
    forgot: "Forgot password",
    send: "Send",
    save: "Save",
    cancel: "Cancel",
    close: "Close",
    confirm: "Confirm",
    remove: "Remove",
    add: "Add",
    or: "or",
    passkey: "Sign in with a passkey",
    school: "Sign in with your school",
    google: "Sign in with Google",
    apple: "Sign in with Apple",
    errConsentRequired: "Please agree to all the terms.",
    errInvalidCredentials: "Wrong email or password.",
    errThrottled: "Too many attempts. Please try again later.",
    errTurnstileFailed: "The human check failed. Please try again.",
    errAccountDisabled: "This account has been disabled.",
    errSecondFactorRequired:
      "This account needs a passkey. Sign in with your password and follow the steps.",
    errSchoolSsoFailed: "School sign-in failed. Please try again.",
    errSchoolSsoUnavailable: "Sign-in for this school is not available.",
    errSchoolSsoNoEmail: "Your school did not share an email address.",
    errTokenInvalid: "This link is no longer valid.",
    errIdTokenInvalid: "Third-party sign-in could not be verified.",
    errEmailUnverified: "The email of that account is not verified.",
    errValidation: "Some of the input is not valid.",
    errInvalidRedirect: "This sign-in request is not valid.",
    errUnavailable: "The service is temporarily unavailable.",
    errForbidden: "You are not allowed to do that.",
    errNotFound: "Not found.",
    errInvalidCode: "The authorization code is invalid or expired.",
    errPasswordNotSet: "This account has no password yet.",
    errIdentityTaken: "That sign-in method belongs to another account.",
    errLastSignInMethod: "You cannot remove your last sign-in method.",
    errUsernameTaken: "That username is taken.",
    errUsernameReserved: "That username is not allowed.",
    errUsernameCooldown: "You changed your username recently. Try again later.",
    errRecentSignInRequired: "Please confirm your identity again first.",
    errGoogleAccountMismatch:
      "That email is linked to a different Google account.",
    errAppleAccountMismatch:
      "That email is linked to a different Apple account.",
    errPasskeyFailed: "Passkey check failed.",
    errPasskeyNeeded: "Add at least one passkey first.",
    errPasskeyLimit: "You have reached the passkey limit.",
    errEmailTaken: "That email is already in use.",
    errConflict: "That cannot be done right now.",
    errInternal: "Something went wrong. Please try again.",
    pending:
      "If the details are right, we sent an email. Please check your inbox.",
    done: "Done.",
    signedOut: "Signed out.",
    terms: "I have read and agree to",
    readTerms: "Terms of Service",
    readPrivacy: "Privacy Policy",
    allow: "Agree and continue",
    continueAs: "Continue",
    working: "Working…",
    reauthTitle: "Enter your password again to confirm it is you",
    checkEmail: "Check your email",
  },
};
export const lang = (navigator.language || "en").toLowerCase().startsWith("zh")
  ? "zh-TW"
  : "en";
export const t = (key) => T[lang][key] ?? T.en[key] ?? key;
document.documentElement.lang = lang;
for (const el of document.querySelectorAll("[data-t]"))
  el.textContent = t(el.dataset.t);
for (const el of document.querySelectorAll("[data-tp]"))
  el.placeholder = t(el.dataset.tp);

export const $ = (sel, root = document) => root.querySelector(sel);

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.code ?? "common.errInternal");
    this.status = status;
    this.code = body?.error?.code ?? "common.errInternal";
    this.body = body?.error ?? {};
  }
}

export async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

// A code the page has no text for (or a key that is not an error code) shows the generic message, never the raw key.
export const errorText = (e) => {
  const key = e instanceof ApiError ? e.code.split(".")[1] : "";
  return /^err/.test(key) && (T[lang][key] ?? T.en[key])
    ? t(key)
    : t("errInternal");
};
export function show(el, text, kind = "info") {
  el.textContent = text;
  el.className = kind === "error" ? "msg error" : "msg";
}

let configPromise;
export const config = () => (configPromise ??= api("GET", "/config"));

// ── Cloudflare Turnstile ──
export async function turnstile(container) {
  const { turnstile_site_key: key } = await config();
  if (!key || key.startsWith("TODO")) return () => "dev";
  await new Promise((resolve, reject) => {
    if (window.turnstile) return resolve();
    const s = document.createElement("script");
    s.src =
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  });
  let token = "";
  const id = window.turnstile.render(container, {
    sitekey: key,
    callback: (v) => (token = v),
    "expired-callback": () => (token = ""),
  });
  return () => {
    const v = token;
    token = "";
    window.turnstile.reset(id);
    return v;
  };
}

// ── WebAuthn (browser JSON helpers: Chrome 129+, Safari 18.4+, Firefox 119+) ──
export const passkeysSupported = () =>
  "PublicKeyCredential" in window &&
  typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function";
export async function getAssertion(options) {
  const cred = await navigator.credentials.get({
    publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
  });
  return cred.toJSON();
}
export async function createCredential(options) {
  const cred = await navigator.credentials.create({
    publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
  });
  return cred.toJSON();
}

// ── navigation ──
/** Where to go after signing in: only a path inside /account. */
export function returnTarget() {
  const r = new URLSearchParams(location.search).get("return");
  return r &&
    r.startsWith("/account") &&
    !r.startsWith("//") &&
    !r.includes("\\")
    ? r
    : "/account";
}
export const goto = (path) => location.assign(path);

export async function nonceHash() {
  const raw = crypto.randomUUID();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw),
  );
  return {
    raw,
    hashed: [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(""),
  };
}

/** Render the Google button (GIS). `onCredential(credential, nonce)`. */
export async function googleButton(container, onCredential) {
  const { google_client_ids: ids } = await config();
  if (!ids.length) return false;
  await new Promise((resolve, reject) => {
    if (window.google?.accounts) return resolve();
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  });
  const n = await nonceHash();
  window.google.accounts.id.initialize({
    client_id: ids[0],
    nonce: n.hashed,
    callback: (r) => onCredential(r.credential, n.raw),
  });
  window.google.accounts.id.renderButton(container, {
    theme: "outline",
    size: "large",
    text: "signin_with",
    width: 340,
  });
  return true;
}

/** Sign in flow result from /auth/*: either a session (user) or a passkey challenge to answer. */
export async function finishSignIn(result, onDone) {
  if (result?.secondFactor) {
    const response = await getAssertion(result.secondFactor.options);
    await api("POST", "/auth/second-factor/verify", {
      challenge_id: result.secondFactor.challengeId,
      response,
    });
  }
  onDone();
}

/** Render a "Sign in with Apple" button (Apple JS, popup). `onCredential(identityToken, rawNonce, name)`. Returns false when off. */
export async function appleButton(button, onCredential) {
  const { apple_services_id: servicesId } = await config();
  if (!servicesId) return false;
  await new Promise((resolve, reject) => {
    if (window.AppleID) return resolve();
    const s = document.createElement("script");
    s.src =
      "https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js";
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  });
  button.classList.remove("hidden");
  button.addEventListener("click", async () => {
    const n = await nonceHash();
    window.AppleID.auth.init({
      clientId: servicesId,
      scope: "name email",
      redirectURI: location.origin + "/account/login",
      usePopup: true,
      nonce: n.hashed,
    });
    try {
      const r = await window.AppleID.auth.signIn();
      const name = r.user?.name
        ? [r.user.name.firstName, r.user.name.lastName]
            .filter(Boolean)
            .join(" ")
        : undefined;
      await onCredential(r.authorization.id_token, n.raw, name);
    } catch (e) {
      // Closing the popup is not an error worth showing.
      if (e?.error !== "popup_closed_by_user") throw e;
    }
  });
  return true;
}
