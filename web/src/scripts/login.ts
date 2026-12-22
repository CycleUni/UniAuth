import { errorTextOf, lang, ssoError, t } from "../i18n/runtime";
import { applyProduct, clientOfReturn, productOfReturn, supportOf } from "../lib/products";
import { $, busy, show } from "../lib/dom";
import { api, publicConfig } from "../lib/api";
import { showError } from "../lib/restriction";
import { answerSecondFactor, finishSignIn, goto, returnTarget, type SecondFactor, type SignInResult } from "../lib/session";
import { getAssertion, isCancelled, passkeysSupported } from "../lib/passkey";
import { startTurnstile } from "../lib/turnstile";
import { leaveIfSignedIn } from "../lib/guest";
import { fedcmButtonSupported } from "../lib/fedcm";
import { googleButton } from "../lib/social";
import { validateForm } from "../lib/validate";

leaveIfSignedIn();

const msg = $("#msg");
const qs = new URLSearchParams(location.search);
const ret = encodeURIComponent(returnTarget());
applyProduct(clientOfReturn(returnTarget()));
const product = productOfReturn(returnTarget());
if (product) {
  $("#context").textContent = t("signInToProduct", { product });
  $("#context").classList.remove("hidden");
}
/**
 * Apple / Google sign in by full-page redirect (api/src/routes/oauthRedirect.ts). Say so instead of flashing the form: only the notice
 * stays until the browser leaves for the provider. Every way back that does not sign in — cancelling at the provider, the browser's
 * back button, stopping the navigation — must give the form back instead of leaving the spinner up (`restoreSignIn`).
 */
let redirecting = false;
let redirectStartedAt = 0;
let redirectTimer: ReturnType<typeof setTimeout> | undefined;
let returnTimer: ReturnType<typeof setTimeout> | undefined;
let hiddenDuringRedirect = false;
/** Undo `startRedirect` (and any busy button a cache restore froze mid-work): the page is operable again. */
function restoreSignIn(cancelled: boolean): void {
  redirecting = false;
  hiddenDuringRedirect = false;
  clearTimeout(redirectTimer);
  clearTimeout(returnTimer);
  for (const id of ["#form", "#links", "#or", "#social"]) $(id).hidden = false;
  for (const b of document.querySelectorAll<HTMLButtonElement>("[aria-busy='true']")) {
    b.disabled = false;
    b.removeAttribute("aria-busy");
    if (b.dataset.t) b.textContent = t(b.dataset.t);
  }
  show(msg, cancelled ? t("signInCancelled") : "");
}
function startRedirect(provider: "apple" | "google"): void {
  redirecting = true;
  hiddenDuringRedirect = false;
  redirectStartedAt = Date.now();
  for (const id of ["#form", "#second-step", "#links", "#or", "#social"]) $(id).hidden = true;
  show(msg, t("redirectingTo", { provider: provider === "apple" ? "Apple" : "Google" }), "loading");
  // Still on this page seconds after asking to leave means the navigation never committed (stopped, blocked, the start route
  // hanging, or — on Apple devices — the system Sign in with Apple sheet was cancelled, which neither navigates back nor fires
  // pageshow: this page simply stays up behind the sheet). Do not spin: give the form back. Leaving for the provider unloads
  // or freezes this page, so the timer only fires while stuck here; if the navigation does commit after all, the browser
  // simply leaves from the restored form.
  clearTimeout(redirectTimer);
  redirectTimer = setTimeout(() => {
    if (redirecting && document.visibilityState === "visible") restoreSignIn(true);
  }, 6_000);
  location.assign(`/account/api/auth/${provider}/start?return=${ret}&lang=${encodeURIComponent(lang)}`);
}
/**
 * The person is back on this page while a redirect is still marked in flight: the provider sheet was dismissed, or they
 * returned to a tab that never left. Restore promptly instead of waiting out the stuck timer. A short delay lets a navigation
 * that is genuinely committing win; restoring first is harmless either way (the browser still leaves).
 */
function backOnPage(): void {
  if (!redirecting || Date.now() - redirectStartedAt < 800) return;
  clearTimeout(returnTimer);
  returnTimer = setTimeout(() => {
    if (redirecting && document.visibilityState === "visible") restoreSignIn(true);
  }, 600);
}
// Back from the provider may restore this page from the back/forward cache with the notice still up and the form hidden.
addEventListener("pageshow", () => {
  if (redirecting) restoreSignIn(true);
});
// The Apple system sheet hides or unfocuses this page; cancelling it brings visibility/focus back without any navigation.
document.addEventListener("visibilitychange", () => {
  if (!redirecting) return;
  if (document.visibilityState === "hidden") hiddenDuringRedirect = true;
  else if (hiddenDuringRedirect) backOnPage();
});
addEventListener("focus", backOnPage);
// A product may ask for one way in first (`method=apple|google|passkey` in the return URL): that button moves above the form.
const wanted = new URLSearchParams(returnTarget().split("?")[1] ?? "").get("method");
// apple / google go straight to the provider by full-page redirect (api/src/routes/oauthRedirect.ts); a failed attempt comes back
// as ?auth_error=<code>, which is shown instead of starting again. Cancelling at the provider is not a failure: it comes back as
// ?auth_error=cancelled and reads as a plain notice.
const authError = qs.get("auth_error");
// Google, Apple or a school said yes, but the account also asks for a passkey (api/src/routes/secondStep.ts): the page goes straight to its
// second step (`resumeSecondStep`), never back to the provider.
const secondStepWaiting = qs.has("second_factor");
// Back from the provider does not always restore the cache: on a fresh load the navigation type is the only sign the person
// already went and came back. Starting again then would trap them — back, redirect, back — with the spinner each time — so a
// back/forward arrival shows the form (the wanted button still sits above it) and lets them choose.
const cameBack = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type === "back_forward";
if (secondStepWaiting) {
  for (const id of ["#form", "#links", "#or", "#social"]) $(id).hidden = true;
  show(msg, t("working"), "loading");
} else if (authError === "cancelled") show(msg, t("signInCancelled"));
else if (authError) show(msg, errorTextOf(authError), "error");
else if ((wanted === "apple" || wanted === "google") && cameBack) show(msg, t("signInCancelled"));
else if (wanted === "apple" || wanted === "google") startRedirect(wanted);
if (wanted === "apple" || wanted === "google" || wanted === "passkey") {
  $("#social").prepend($(`#${wanted}`));
  if (wanted === "google") $("#social").prepend($("#google-fedcm"));
  $("#form").before($("#social"), $("#or"));
}
$<HTMLAnchorElement>("#reg").href = `/account/register?return=${ret}`;
$<HTMLAnchorElement>("#forgot").href = `/account/forgot-password?return=${ret}`;
if (qs.get("sso_error")) show(msg, ssoError(qs.get("sso_error")!), "error");

// A failed third-party script (blocked, offline) must not stop the form, which is wired first below.
const soft = <T>(fn: () => Promise<T>) => fn().catch(() => undefined);
const token = startTurnstile($("#ts"));
const done = () => goto(returnTarget());
/** Run a sign-in step; `trigger` (the pressed button) is busy meanwhile. A cancelled passkey prompt is not an error. */
const run = async (fn: () => Promise<unknown>, trigger?: HTMLButtonElement) => {
  const go = async () => {
    try {
      show(msg, "");
      await fn();
    } catch (e) {
      if (isCancelled(e)) show(msg, t("passkeyCancelled"));
      else showError(msg, e, clientOfReturn(returnTarget()));
    }
  };
  await (trigger ? busy(trigger, t("working"), go) : go());
};

/**
 * The account always asks for a passkey: the card turns into its second step (title, why, one button). The browser's prompt opens
 * only when the person presses the button, and "can't use it" leads to the product's support mailbox.
 */
function secondStep(sf: SecondFactor): void {
  const title = document.querySelector<HTMLElement>(".auth-card h1");
  if (title) {
    title.dataset.t = "secondStepTitle";
    title.textContent = t("secondStepTitle");
    title.tabIndex = -1;
  }
  for (const id of ["#form", "#links", "#or", "#social"]) $(id).classList.add("hidden");
  $<HTMLAnchorElement>("#passkey-help").href = `mailto:${supportOf(clientOfReturn(returnTarget()))}`;
  $<HTMLAnchorElement>("#step-back").href = location.pathname + location.search;
  $("#second-step").hidden = false;
  show(msg, "");
  const go = $<HTMLButtonElement>("#use-passkey");
  go.onclick = () =>
    run(async () => {
      await answerSecondFactor(sf);
      done();
    }, go);
  title?.focus();
}
const signedIn = (result: SignInResult | null) => finishSignIn(result, done, secondStep);
/** Pick up the waiting second step, once. When it is gone (expired, already used) the form comes back with the reason. */
async function resumeSecondStep(): Promise<void> {
  // Reloading, or "back to sign in", must show the form: neither ask again for a spent step nor start the provider again.
  history.replaceState(null, "", `${location.pathname}?return=${ret}&auth_error=cancelled`);
  try {
    signedIn(await api<SignInResult>("POST", "/auth/second-factor/options"));
  } catch (e) {
    restoreSignIn(false);
    showError(msg, e, clientOfReturn(returnTarget()));
  }
}
if (secondStepWaiting) void resumeSecondStep();

$("#form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm($("#form"))) return;
  void run(
    async () =>
      signedIn(
        await api<SignInResult>("POST", "/auth/login", {
          email: $<HTMLInputElement>("#email").value,
          password: $<HTMLInputElement>("#password").value,
          turnstile: token(),
        }),
      ),
    $<HTMLButtonElement>("#submit"),
  );
});

// The two requests the buttons wait for go out together, and the area keeps its room meanwhile so the form does not jump when they land.
const social = $("#social");
social.style.minHeight = "7.5rem";
type SsoSchool = { id: string; name: string; buttonLabel?: string; translations?: Record<string, { name?: string }> };
const schoolsReq = soft(() => api<{ schools: SsoSchool[] }>("GET", "/sso/schools"));
const configReq = soft(() => publicConfig());

// Passkeys need nothing from the server: their button shows at once.
if (passkeysSupported()) {
  const b = $<HTMLButtonElement>("#passkey");
  b.classList.remove("hidden");
  b.addEventListener("click", () =>
    run(async () => {
      const { challengeId, options } = await api("POST", "/auth/passkey/options", {});
      await api("POST", "/auth/passkey/verify", {
        challenge_id: challengeId,
        response: await getAssertion(options),
      });
      done();
    }, b),
  );
}

/**
 * Google's own button, which opens the browser's account chooser over this page (FedCM). False when it cannot be shown (script blocked,
 * browser without it): the button that leaves for Google by redirect is shown then.
 */
async function googleFedcm(): Promise<boolean> {
  if (!fedcmButtonSupported()) return false;
  const box = $("#google-fedcm");
  box.classList.remove("hidden");
  const shown = await soft(() =>
    googleButton(box, (credential, nonce) =>
      run(async () => signedIn(await api<SignInResult>("POST", "/auth/google", { credential, nonce, locale: lang }))),
    ),
  );
  if (!shown) box.classList.add("hidden");
  return !!shown;
}

// Both buttons leave for the provider (Google's only without FedCM); they show when the provider is configured.
const [cfg, sso] = await Promise.all([configReq, schoolsReq]);
const googleShown = !!cfg?.google_client_ids.length && (await googleFedcm());
for (const [id, on] of [
  ["google", !!cfg?.google_client_ids.length && !googleShown],
  ["apple", !!cfg?.apple_services_id],
] as const)
  if (on) {
    const b = $<HTMLButtonElement>(`#${id}`);
    b.classList.remove("hidden");
    b.addEventListener("click", () => startRedirect(id));
  }
for (const s of sso?.schools ?? []) {
  const a = document.createElement("a");
  a.className = "button secondary full";
  a.href = `/account/api/sso/start?school=${encodeURIComponent(s.id)}&return_to=${ret}&lang=${encodeURIComponent(lang)}`;
  a.textContent = s.buttonLabel ?? s.translations?.[document.documentElement.lang]?.name ?? s.name;
  $("#schools").append(a);
}
social.style.minHeight = "";
