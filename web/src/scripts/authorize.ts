// The browser entry products send people to: GET /account/authorize?client_id&redirect_uri&state&code_challenge&code_challenge_method=S256[&nonce][&prompt=login][&max_age]
import { t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { ApiError, api, config } from "../lib/api";
import { getAssertion, passkeysSupported } from "../lib/passkey";
import { showError } from "../lib/restriction";
import { goto } from "../lib/session";
import { PRODUCT_NAMES, applyProduct } from "../lib/products";

const msg = $("#msg");
const q = new URLSearchParams(location.search);
const body = {
  client_id: q.get("client_id") ?? "",
  redirect_uri: q.get("redirect_uri") ?? "",
  state: q.get("state") ?? "",
  code_challenge: q.get("code_challenge") ?? "",
  code_challenge_method: q.get("code_challenge_method") ?? "S256",
  ...(q.get("nonce") ? { nonce: q.get("nonce") } : {}),
  ...(q.get("prompt") === "login" ? { prompt: "login" } : {}),
  ...(q.get("max_age") ? { max_age: Number(q.get("max_age")) } : {}),
  ...(q.get("require") === "passkey" ? { require: "passkey" } : {}),
};
applyProduct(body.client_id);
if (body.client_id in PRODUCT_NAMES) {
  $("#context").textContent = t("signInToProduct", { product: PRODUCT_NAMES[body.client_id]! });
  $("#context").classList.remove("hidden");
}
const here = () => `/account/login?return=${encodeURIComponent(location.pathname + location.search)}`;

// The documents are published on each product's About site (VitePress; Chinese at the root, English under en/). They are
// read in a frame with ?embed, the way the apps embed them: the site hides its own navigation and posts link clicks
// (`uc-link`) and the page title (`uc-title`) to the host, which opens links itself.
const NAMES = PRODUCT_NAMES;
let about: Record<string, string> = {};
const pageUrl = (doc: string, page: string) => `${about[doc]}${document.documentElement.lang === "en" ? "en/" : ""}${page}`;
const trusted = (origin: string) => Object.values(about).some((b) => new URL(b).origin === origin);

const reader = $<HTMLDialogElement>("#reader");
const frame = $<HTMLIFrameElement>("#reader-frame");
// The About site follows the page's color scheme (its own ?theme=light|dark).
const theme = () => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
function openReader(url: string, title: string) {
  $("#reader-title").textContent = title;
  frame.src = `${url}?embed=1&theme=${theme()}`;
  if (!reader.open) reader.showModal();
}
$("#reader-close").addEventListener("click", () => reader.close());
reader.addEventListener("close", () => (frame.src = "about:blank"));
window.addEventListener("message", (e) => {
  if (e.source !== frame.contentWindow || !trusted(e.origin) || typeof e.data?.type !== "string") return;
  if (e.data.type === "uc-title" && typeof e.data.title === "string") $("#reader-title").textContent = e.data.title;
  if (e.data.type === "uc-link" && typeof e.data.href === "string") {
    let to: URL;
    try {
      to = new URL(e.data.href);
    } catch {
      return;
    }
    if (to.protocol !== "https:") return;
    // Another page of a trusted About site stays in the reader; anything else opens in a tab of its own.
    if (trusted(to.origin)) frame.src = `${to.origin}${to.pathname}?embed=1&theme=${theme()}`;
    else window.open(to.href, "_blank", "noopener");
  }
});

async function attempt(): Promise<void> {
  try {
    const { redirect } = await api<{ redirect: string }>("POST", "/authorize", body);
    location.replace(redirect);
  } catch (e) {
    if (!(e instanceof ApiError)) return show(msg, t("errInternal"), "error");
    if (e.code === "common.errUnauthorized" || e.code === "auth.errSessionExpired") return goto(here());
    if (e.code === "auth.errRecentSignInRequired") {
      await api("POST", "/auth/logout").catch(() => undefined); // the product asked for a fresh sign-in
      return goto(here());
    }
    if (e.code === "auth.errConsentRequired") return askConsent(e.body.documents ?? []);
    // require=passkey and the session was not proven with one: ask for it once, then continue. A second refusal is shown, not looped.
    if (e.code === "auth.errSecondFactorRequired" && body.require === "passkey" && !passkeyTried) return askPasskey();
    showError(msg, e, body.client_id);
  }
}

let passkeyTried = false;
/** The product asked for `require=passkey` (docs/08 §D.1): sign in with a passkey on this site's own origin, then run the authorization again. */
function askPasskey(): void {
  show(msg, "");
  $("#passkey-intro").textContent = t("authorizePasskeyIntro", { product: PRODUCT_NAMES[body.client_id] ?? "CycleUni" });
  const go = $<HTMLButtonElement>("#passkey-go");
  $("#passkey-step").classList.remove("hidden");
  if (!passkeysSupported()) {
    go.classList.add("hidden");
    return show(msg, t("authorizePasskeyUnsupported"), "error");
  }
  go.onclick = async () => {
    go.disabled = true;
    show(msg, "");
    try {
      const { challengeId, options } = await api("POST", "/auth/passkey/options", {});
      await api("POST", "/auth/passkey/verify", { challenge_id: challengeId, response: await getAssertion(options) });
      passkeyTried = true;
      $("#passkey-step").classList.add("hidden");
      show(msg, t("working"), "loading");
      await attempt();
    } catch (e) {
      // A cancelled or failed browser prompt is a DOMException, not an ApiError.
      if (e instanceof ApiError) showError(msg, e, body.client_id);
      else show(msg, t("errPasskeyFailed"), "error");
    } finally {
      go.disabled = false;
    }
  };
}

async function askConsent(documents: string[]): Promise<void> {
  show(msg, "");
  const { terms, about: bases } = await config();
  about = bases;
  $("#intro").textContent = t("consentIntro", { product: NAMES[body.client_id] ?? "CycleUni" });
  const box = $("#docs");
  box.replaceChildren();
  for (const d of documents) {
    const row = document.createElement("div");
    row.className = "doc-row";
    const label = document.createElement("label");
    label.className = "check";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.dataset.doc = d;
    const text = document.createElement("span");
    text.textContent = `${t("terms")} ${NAMES[d]}`;
    label.append(check, text);
    row.append(label);
    const version = document.createElement("span");
    version.className = "doc-version";
    version.textContent = t("termsVersion", { version: terms[d] ?? "" });
    label.append(version);
    const links = document.createElement("div");
    links.className = "doc-links";
    row.append(links);
    for (const [page, key] of [
      ["terms", "readTerms"],
      ["privacy", "readPrivacy"],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "secondary small";
      b.textContent = t(key);
      b.addEventListener("click", () => openReader(pageUrl(d, page), `${NAMES[d]} ${t(key)}`));
      links.append(b);
    }
    box.append(row);
  }
  $("#consents").classList.remove("hidden");
  $("#agree").onclick = async () => {
    const boxes = [...box.querySelectorAll("input")];
    if (!boxes.every((b) => b.checked)) return show(msg, t("errConsentRequired"), "error");
    try {
      for (const b of boxes)
        await api("POST", "/consents", {
          document: b.dataset.doc,
          version: terms[b.dataset.doc!],
        });
      $("#consents").classList.add("hidden");
      await attempt();
    } catch (e) {
      showError(msg, e, body.client_id);
    }
  };
}

show(msg, t("working"), "loading");
await attempt();
