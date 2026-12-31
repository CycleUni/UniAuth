import { errorTextOf, lang, onLangChange, ssoError, t } from "../i18n/runtime";
import { applyProduct, clientOfReturn, productOfReturn, supportOf } from "../lib/products";
import { $, busy, leaving, releaseBusy, show, stale } from "../lib/dom";
import { api, publicConfig } from "../lib/api";
import { showError } from "../lib/restriction";
import { answerSecondFactor, finishSignIn, goto, returnTarget, type SecondFactor, type SignInResult } from "../lib/session";
import { getAssertion, isCancelled, passkeysSupported, suggestsPasskeys } from "../lib/passkey";
import { passkeyAutofill, type Assertion } from "../lib/passkey-autofill";
import { startTurnstile } from "../lib/turnstile";
import { leaveIfSignedIn } from "../lib/guest";
import { fedcmSupported } from "../lib/fedcm";
import { closeGooglePrompt, googleChooser, googlePrompt } from "../lib/social";
import { validateForm } from "../lib/validate";
import { findable, type SsoSchool } from "../lib/school-detect";
import { listSchools, schoolMode } from "../lib/school-mode";
import { schoolName } from "../lib/school-view";

const signedOut = leaveIfSignedIn();
/** The person has started to sign in: Google's chooser no longer comes up over that. */
let engaged = false;
const engage = () => {
  engaged = true;
  closeGooglePrompt();
  autofill.stop();
};

/** Sign in with a passkey, whichever way it was picked. */
const passkeySignIn = async ({ challengeId, response }: Assertion) => {
  await api("POST", "/auth/passkey/verify", { challenge_id: challengeId, response, client_id });
  await done();
};
const autofill = passkeyAutofill({
  challenge: () => api("POST", "/auth/passkey/options", {}),
  ask: getAssertion,
  picked: (answer) => run(() => passkeySignIn(answer), $<HTMLButtonElement>("#submit")),
  visible: () => document.visibilityState === "visible",
});
/** Passkeys in the e-mail field's suggestions, while the form is what the person sees. */
async function offerPasskeys(): Promise<void> {
  await signedOut; // someone already signed in is on the way out of this page
  if (redirecting || $("#form").hidden || !$("#second-step").hidden || !(await suggestsPasskeys())) return;
  await autofill.offer();
}

const msg = $("#msg");
const qs = new URLSearchParams(location.search);
const ret = encodeURIComponent(returnTarget());
/** The product this sign-in is for: sent with it, and recorded there. */
const client_id = clientOfReturn(returnTarget());
applyProduct(client_id);
const product = productOfReturn(returnTarget());
if (product) $("#context").classList.remove("hidden");
document.documentElement.classList.remove("for-product"); // boot.js kept the line's room until here
const drawContext = () => void (product && ($("#context").textContent = t("signInToProduct", { product })));
drawContext();
/** The message line, remembered so a language change writes it again. */
let drawMsg: () => void = () => undefined;
const say = (draw: () => void): void => (drawMsg = draw)();
const failed = (e: unknown) => say(() => showError(msg, e, client_id));
/** Everything on the card but its title and message: what steps aside for a redirect notice or the second step. */
const FORM_PARTS = ["#form", "#links", "#or", "#social", "#signup"];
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
  for (const id of FORM_PARTS) $(id).hidden = false;
  releaseBusy();
  say(() => show(msg, cancelled ? t("signInCancelled") : ""));
  void offerPasskeys();
}
function startRedirect(provider: "apple" | "google"): void {
  redirecting = true;
  engage();
  hiddenDuringRedirect = false;
  redirectStartedAt = Date.now();
  for (const id of ["#second-step", ...FORM_PARTS]) $(id).hidden = true;
  say(() => show(msg, t("redirectingTo", { provider: provider === "apple" ? "Apple" : "Google" }), "loading"));
  msg.classList.add("now"); // it replaces the button just pressed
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
// Or with the button of a finished sign-in still busy (`leaving`): it works again.
addEventListener("pageshow", (ev) => {
  if (redirecting) restoreSignIn(true);
  else if (ev.persisted) releaseBusy();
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
  for (const id of FORM_PARTS) $(id).hidden = true;
  say(() => show(msg, t("working"), "loading"));
} else if (authError === "cancelled") say(() => show(msg, t("signInCancelled")));
else if (authError) say(() => show(msg, errorTextOf(authError), "error"));
else if ((wanted === "apple" || wanted === "google") && cameBack) say(() => show(msg, t("signInCancelled")));
else if (wanted === "apple" || wanted === "google") startRedirect(wanted);
if (wanted === "apple" || wanted === "google" || wanted === "passkey") {
  $("#social").prepend($(`#${wanted}`));
  $("#form").before($("#social"), $("#or"));
}
document.documentElement.classList.remove("no-form-yet"); // boot.js held the form back until the lines above had decided
$<HTMLAnchorElement>("#reg").href = `/account/register?return=${ret}`;
$<HTMLAnchorElement>("#forgot").href = `/account/forgot-password?return=${ret}`;
// A school sign-in of an unconfirmed address is not a failure to retry: a confirmation mail is on its way, and the page says so.
if (qs.get("sso_error") === "auth.errEmailUnverified") say(() => show(msg, t("ssoConfirmSent")));
// The school's address matched an account that asks for a passkey: nothing was linked; that is done from the account page.
else if (qs.get("sso_error") === "auth.errSecondFactorRequired") say(() => show(msg, t("ssoNeedsPasskey"), "error"));
else if (qs.get("sso_error")) say(() => show(msg, ssoError(qs.get("sso_error")!), "error"));

// A failed third-party script (blocked, offline) must not stop the form, which is wired first below.
const soft = <T>(fn: () => Promise<T>) => fn().catch(() => undefined);
const token = startTurnstile($("#ts"));
/** Signed in: the pressed button stays busy until the browser has left. */
const done = () => {
  goto(returnTarget());
  return leaving();
};
/** Run a sign-in step; `trigger` (the pressed button) is busy meanwhile. A cancelled passkey prompt is not an error. */
const run = async (fn: () => Promise<unknown>, trigger?: HTMLButtonElement) => {
  engage();
  const go = async () => {
    try {
      stale(msg);
      await fn();
    } catch (e) {
      if (isCancelled(e)) say(() => show(msg, t("passkeyCancelled")));
      else failed(e);
    }
  };
  await (trigger ? busy(trigger, t("working"), go) : go());
  void offerPasskeys(); // still here: the attempt did not sign in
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
  for (const id of FORM_PARTS) $(id).classList.add("hidden");
  $<HTMLAnchorElement>("#passkey-help").href = `mailto:${supportOf(client_id)}`;
  $<HTMLAnchorElement>("#step-back").href = location.pathname + location.search;
  $("#second-step").hidden = false;
  say(() => show(msg, ""));
  const go = $<HTMLButtonElement>("#use-passkey");
  go.onclick = () =>
    run(async () => {
      await answerSecondFactor(sf, client_id);
      await done();
    }, go);
  title?.focus();
}
const signedIn = (result: SignInResult | null) => finishSignIn(result, done, secondStep);
/** Pick up the waiting second step, once. When it is gone (expired, already used) the form comes back with the reason. */
async function resumeSecondStep(): Promise<void> {
  // Reloading, or "back to sign in", must show the form: neither ask again for a spent step nor start the provider again.
  history.replaceState(null, "", `${location.pathname}?return=${ret}&auth_error=cancelled`);
  try {
    await signedIn(await api<SignInResult>("POST", "/auth/second-factor/options"));
  } catch (e) {
    restoreSignIn(false);
    failed(e);
  }
}
if (secondStepWaiting) void resumeSecondStep();

// A school address with no password goes to the school's own page (lib/school-mode.ts). Where the list fails, this is the password form.
const schoolList = listSchools();
const email = $<HTMLInputElement>("#email");
const password = $<HTMLInputElement>("#password");
const submit = $<HTMLButtonElement>("#submit");
const mode = schoolMode({
  schools: schoolList,
  email,
  password,
  away: [password.closest<HTMLElement>(".field")!, $("#ts")],
  gone: [$("#forgot")],
  submit,
  submitKey: "signIn",
  switcher: $<HTMLButtonElement>("#method-switch"),
  backKey: "usePasswordSignIn",
  say: $("#method-say"),
  returnTo: returnTarget(),
});
$("#form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!password.value && !mode.listed()) await busy(submit, t("working"), mode.ready);
  const school = mode.school();
  if (school) {
    if (validateForm(email.closest<HTMLElement>(".field")!)) void run(() => mode.start(school), submit);
    return;
  }
  if (!validateForm($("#form"))) return;
  void run(
    async () =>
      signedIn(
        await api<SignInResult>("POST", "/auth/login", {
          email: email.value,
          password: password.value,
          turnstile: token(),
          client_id,
        }),
      ),
    submit,
  );
});

// Passkeys: in the e-mail field's suggestions. The button is for a browser that has passkeys but cannot suggest them, and for a product
// that asked for one.
void offerPasskeys();
document.addEventListener("visibilitychange", () => void (document.visibilityState === "visible" && offerPasskeys()));
if (passkeysSupported()) {
  const b = $<HTMLButtonElement>("#passkey");
  if (wanted === "passkey") b.classList.remove("hidden");
  else void suggestsPasskeys().then((can) => b.classList.toggle("hidden", can));
  b.addEventListener("click", () =>
    run(async () => {
      const { challengeId, options } = await api("POST", "/auth/passkey/options", {});
      await passkeySignIn({ challengeId, response: await getAssertion(options) });
    }, b),
  );
}

/**
 * Google's account chooser, opened by the browser over this page (FedCM) as soon as it is known that nobody is signed in. It is an offer
 * beside the page's own button, which works everywhere: a browser without FedCM, without a Google account, or whose person
 * closed the chooser lately shows nothing. Not offered when the page has something to say first, or in the window a browser opened for a
 * product's own chooser.
 */
async function offerGoogle(): Promise<void> {
  if (redirecting || secondStepWaiting || authError || qs.has("sso_error") || returnTarget() === "/account/fedcm") return;
  if (!fedcmSupported() || !(await signedOut)) return;
  await googlePrompt(
    () => !engaged,
    (credential, nonce) =>
      run(async () => signedIn(await api<SignInResult>("POST", "/auth/google", { credential, nonce, locale: lang, client_id })), $<HTMLButtonElement>("#google")),
  );
}

// Which providers are configured is in the bundle and in the page's own HTML; the lines below only matter for a build without it.
void soft(async () => {
  const cfg = await publicConfig();
  $("#google").classList.toggle("hidden", !cfg.google_client_ids.length);
  $("#apple").classList.toggle("hidden", !cfg.apple_services_id);
  if (cfg.google_client_ids.length) await offerGoogle();
});
$("#apple").addEventListener("click", () => startRedirect("apple"));
/** Google's window was closed or its answer refused once: the next press goes to Google's own page, which always works. */
let chooserSpent = false;
$("#google").addEventListener("click", () => {
  if (chooserSpent || !fedcmSupported()) return startRedirect("google");
  chooserSpent = true;
  void run(async () => {
    const answer = await googleChooser();
    if (answer === "unavailable") return startRedirect("google");
    if (answer === "closed") return say(() => show(msg, t("signInCancelled")));
    await signedIn(await api<SignInResult>("POST", "/auth/google", { credential: answer.credential, nonce: answer.nonce, locale: lang, client_id }));
  }, $<HTMLButtonElement>("#google"));
});

// A school the address field cannot find (no mailbox domain of its own) keeps a button here, at the end of the list, so nothing
// above it moves.
let schools: SsoSchool[] = [];
const drawSchools = () =>
  $("#schools").replaceChildren(
    ...schools.map((s) => {
      const a = document.createElement("a");
      a.className = "button secondary full";
      a.href = `/account/api/sso/start?school=${encodeURIComponent(s.id)}&return_to=${ret}&lang=${encodeURIComponent(lang)}`;
      a.textContent = s.buttonLabel ?? schoolName(s, lang, s.name);
      return a;
    }),
  );
void soft(async () => {
  const all = await schoolList;
  schools = all.filter((s) => !findable(s, all));
  drawSchools();
});

// The page is not reloaded for a language change (lib/validate.ts redraws the form's messages): redraw what this script wrote.
onLangChange(() => {
  drawContext();
  drawMsg();
  drawSchools();
});
