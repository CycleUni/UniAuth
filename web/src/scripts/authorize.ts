// The browser entry products send people to: GET /account/authorize?client_id&redirect_uri&state&code_challenge&code_challenge_method=S256[&nonce][&prompt=login][&max_age][&fresh=1]
import { onLangChange, t } from "../i18n/runtime";
import { $, busy, leaving, releaseBusy, show } from "../lib/dom";
import { ApiError, api, config } from "../lib/api";
import { getAssertion, isCancelled, passkeysSupported } from "../lib/passkey";
import { showError } from "../lib/restriction";
import { closeFedcmWindow, resolveFedcm } from "../lib/fedcm";
import { goto } from "../lib/session";
import { afterFreshSignIn } from "../lib/fresh";
import { applyProduct, productName as nameOf } from "../lib/products";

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
const fedcm = q.get("fedcm") === "1";
applyProduct(body.client_id);
const productName = nameOf(body.client_id);
// The title names who is asking ("UniCou wants to use your CycleUni account"); an unknown client keeps the plain "Continue".
const drawTitle = () => {
  const title = $("#title");
  title.removeAttribute("data-t");
  title.textContent = t("authorizeHeading", { product: productName ?? "" });
};
if (productName) {
  drawTitle();
  $("#context").textContent = productName; // beside its mark
  $("#context").classList.remove("hidden");
}
document.documentElement.classList.remove("for-product"); // boot.js kept the line's room until here
// Back from the back/forward cache: a button that had left for elsewhere works again.
addEventListener("pageshow", (ev) => ev.persisted && releaseBusy());
// A language change redraws what the script wrote itself (the page is not reloaded: a reload would send the authorization again).
let redrawMsg: (() => void) | undefined;
let passkeyShown = false;
let drawConsent: (() => void) | undefined;
const fail = (e: unknown) => {
  redrawMsg = () => showError(msg, e, body.client_id);
  redrawMsg();
};
/** The message line, by i18n key: remembered so a language change can write it again. An empty key clears it. */
const say = (key: string, kind: "info" | "error" | "loading" = "info") => {
  redrawMsg = key ? () => show(msg, t(key), kind) : undefined;
  show(msg, key ? t(key) : "", kind);
};
const drawCancel = () =>
  ($("#cancel").textContent = t("cancelBack", {
    product: productName ?? "CycleUni",
  }));
const drawPasskeyIntro = () =>
  ($("#passkey-intro").textContent = t("authorizePasskeyIntro", {
    product: nameOf(body.client_id) ?? "CycleUni",
  }));
onLangChange(() => {
  if (productName) drawTitle();
  drawCancel();
  if (passkeyShown) drawPasskeyIntro();
  drawConsent?.();
  redrawMsg?.();
});
const loginFor = (target: string) => `/account/login?return=${encodeURIComponent(target)}`;
const here = () => loginFor(location.pathname + location.search);

/**
 * The page stopped before going back (terms, a passkey, an error): show which account is signed in, with a way to switch, and a
 * way back to the product without agreeing. Costs one GET /me, only on these paths: a plain sign-in redirects without it.
 */
let paused = false;
async function pause(canCancel = true): Promise<void> {
  if (canCancel && productName) $("#cancel").classList.remove("hidden");
  await account();
}
/** The signed-in account's row. Awaited before the rest of a step shows, so the step appears once and complete, not in pieces. */
async function account(): Promise<void> {
  if (paused) return;
  paused = true;
  try {
    const me = await api<{ displayName: string; email: string }>("GET", "/me");
    $("#az-name").textContent = me.displayName;
    $("#az-email").textContent = me.email;
    $("#az-avatar").textContent = [...me.displayName.trim()][0]?.toUpperCase() ?? "";
    $("#signed-in").hidden = false;
  } catch {
    paused = false; // no row; the switch would only lead to the sign-in page anyway
  }
}
drawCancel();
$("#cancel").addEventListener("click", (ev) =>
  busy(ev.currentTarget as HTMLButtonElement, t("working"), async () => {
    if (fedcm) closeFedcmWindow();
    try {
      const { redirect } = await api<{ redirect: string }>("POST", "/authorize/cancel", {
        client_id: body.client_id,
        redirect_uri: body.redirect_uri,
        state: body.state,
      });
      location.replace(redirect);
    } catch (e) {
      return fail(e);
    }
    await leaving();
  }),
);
$("#switch").addEventListener("click", (ev) =>
  busy(ev.currentTarget as HTMLButtonElement, t("working"), async () => {
    await api("POST", "/auth/logout").catch(() => undefined);
    goto(here());
    await leaving();
  }),
);

// The documents are published on each product's About site (VitePress; Chinese at the root, English under en/; no zh-HK
// document, so zh-HK reads the root Chinese document as an explicit fallback). They are
// read in a frame with ?embed, the way the apps embed them: the site hides its own navigation and posts link clicks
// (`uc-link`) and the page title (`uc-title`) to the host, which opens links itself.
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
    // A window the browser opened for FedCM (routes/fedcm.ts): the page that asked is still open and takes the code itself.
    const code = new URL(redirect).searchParams.get("code");
    if (fedcm && code) return void ((await resolveFedcm(code)) || say("errInternal", "error"));
    location.replace(redirect);
  } catch (e) {
    if (!(e instanceof ApiError)) return say("errInternal", "error");
    if (e.code === "common.errUnauthorized" || e.code === "auth.errSessionExpired") return goto(here());
    if (e.code === "auth.errRecentSignInRequired") {
      await api("POST", "/auth/logout").catch(() => undefined); // the product asked for a fresh sign-in
      return goto(here());
    }
    if (e.code === "auth.errConsentRequired")
      return askConsent(e.body.documents ?? []).catch(async (err) => {
        await pause();
        fail(err); // the documents could not be read: say so, never spin on
      });
    // require=passkey and the session was not proven with one: ask for it once, then continue. A second refusal is shown, not looped.
    if (e.code === "auth.errSecondFactorRequired" && body.require === "passkey" && !passkeyTried) return askPasskey();
    await pause(e.code !== "auth.errInvalidRedirect");
    fail(e);
  }
}

let passkeyTried = false;
/** The product asked for `require=passkey` (docs/08 §D.1): sign in with a passkey on this site's own origin, then run the authorization again. */
async function askPasskey(): Promise<void> {
  await pause();
  say("");
  passkeyShown = true;
  drawPasskeyIntro();
  const go = $<HTMLButtonElement>("#passkey-go");
  $("#passkey-step").classList.remove("hidden");
  if (!passkeysSupported()) {
    go.classList.add("hidden");
    return say("authorizePasskeyUnsupported", "error");
  }
  go.onclick = () =>
    busy(go, t("working"), async () => {
      say("");
      try {
        const { challengeId, options } = await api("POST", "/auth/passkey/options", {});
        await api("POST", "/auth/passkey/verify", {
          challenge_id: challengeId,
          response: await getAssertion(options),
          client_id: body.client_id,
        });
        passkeyTried = true;
        $("#passkey-step").classList.add("hidden");
        say("working", "loading");
        await attempt();
      } catch (e) {
        // A cancelled browser prompt is a DOMException, not an ApiError: say so plainly, it is not a failure.
        if (e instanceof ApiError) fail(e);
        else if (isCancelled(e)) say("passkeyCancelled");
        else say("errPasskeyFailed", "error");
      }
    });
}

const box0 = () => $("#docs");
async function askConsent(documents: string[]): Promise<void> {
  const [{ terms, about: bases }] = await Promise.all([config(), account()]); // the "working" line stays up meanwhile
  about = bases;
  // Drawn again on a language change; what was ticked stays ticked.
  drawConsent = () => {
    const ticked = new Set([...box0().querySelectorAll("input:checked")].map((i) => (i as HTMLInputElement).dataset.doc));
    $("#intro").textContent = t("consentIntro", {
      product: nameOf(body.client_id) ?? "CycleUni",
    });
    const box = box0();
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
      text.textContent = `${t("terms")} ${nameOf(d) ?? d}`;
      const version = document.createElement("span");
      version.className = "doc-version";
      version.textContent = t("termsVersion", { version: terms[d] ?? "" });
      text.append(version);
      label.append(check, text);
      row.append(label);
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
        b.addEventListener("click", () => openReader(pageUrl(d, page), `${nameOf(d) ?? d} ${t(key)}`));
        links.append(b);
      }
      box.append(row);
    }
    for (const i of box0().querySelectorAll("input")) i.checked = ticked.has(i.dataset.doc);
  };
  drawConsent();
  say("");
  $("#consents").classList.remove("hidden");
  void pause(); // the way back
  const agree = $<HTMLButtonElement>("#agree");
  agree.onclick = () =>
    busy(agree, t("working"), async () => {
      const boxes = [...box0().querySelectorAll("input")];
      if (!boxes.every((b) => b.checked)) return say("errConsentRequired", "error");
      try {
        for (const b of boxes)
          await api("POST", "/consents", {
            document: b.dataset.doc,
            version: terms[b.dataset.doc!],
          });
        $("#consents").classList.add("hidden");
        say("working", "loading");
        await attempt();
      } catch (e) {
        fail(e);
      }
    });
}

/** The product's session was signed out in this browser: end the one here too, before it can answer, and ask who it is now. */
async function signInAfresh(target: string): Promise<void> {
  try {
    await api("POST", "/auth/logout");
  } catch (e) {
    await pause();
    return fail(e); // still signed in as the last person: do not go on
  }
  goto(loginFor(target));
}

say("working", "loading");
const afresh = afterFreshSignIn(location.pathname, location.search);
await (afresh === null ? attempt() : signInAfresh(afresh));
