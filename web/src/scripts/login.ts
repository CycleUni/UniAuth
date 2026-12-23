import { errorTextOf, lang, onLangChange, ssoError, t } from "../i18n/runtime";
import { applyProduct, clientOfReturn, productOfReturn, supportOf } from "../lib/products";
import { $, busy, leaving, releaseBusy, show, stale } from "../lib/dom";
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
if (product) $("#context").classList.remove("hidden");
document.documentElement.classList.remove("for-product"); // boot.js kept the line's room until here
const drawContext = () => void (product && ($("#context").textContent = t("signInToProduct", { product })));
drawContext();
/** The message line, remembered so a language change writes it again. */
let drawMsg: () => void = () => undefined;
const say = (draw: () => void): void => (drawMsg = draw)();
const failed = (e: unknown) => say(() => showError(msg, e, clientOfReturn(returnTarget())));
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
}
function startRedirect(provider: "apple" | "google"): void {
  redirecting = true;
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
  $("#social").prepend($(wanted === "google" ? "#google-cell" : `#${wanted}`));
  $("#form").before($("#social"), $("#or"));
}
document.documentElement.classList.remove("no-form-yet"); // boot.js held the form back until the lines above had decided
$<HTMLAnchorElement>("#reg").href = `/account/register?return=${ret}`;
$<HTMLAnchorElement>("#forgot").href = `/account/forgot-password?return=${ret}`;
if (qs.get("sso_error")) say(() => show(msg, ssoError(qs.get("sso_error")!), "error"));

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
  $<HTMLAnchorElement>("#passkey-help").href = `mailto:${supportOf(clientOfReturn(returnTarget()))}`;
  $<HTMLAnchorElement>("#step-back").href = location.pathname + location.search;
  $("#second-step").hidden = false;
  say(() => show(msg, ""));
  const go = $<HTMLButtonElement>("#use-passkey");
  go.onclick = () =>
    run(async () => {
      await answerSecondFactor(sf);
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

// Passkeys need nothing from the server; a browser without them loses the button before it is ever seen in the right language.
if (passkeysSupported()) {
  const b = $<HTMLButtonElement>("#passkey");
  b.addEventListener("click", () =>
    run(async () => {
      const { challengeId, options } = await api("POST", "/auth/passkey/options", {});
      await api("POST", "/auth/passkey/verify", {
        challenge_id: challengeId,
        response: await getAssertion(options),
      });
      await done();
    }, b),
  );
} else $("#passkey").classList.add("hidden");

const googleCell = $("#google-cell");
const ours = $<HTMLButtonElement>("#google");
const googleBox = $("#google-fedcm");
const showGoogles = (theirs: boolean) => {
  googleCell.classList.toggle("ready", theirs);
  googleBox.inert = !theirs; // painted all along (account.css), so kept from the keyboard and screen readers until it is seen
};
/**
 * Google's own button, which opens the browser's account chooser over this page (FedCM). It is drawn unseen in the same place as ours
 * and takes over once its frame has a size, which Google gives it when the button inside is drawn; until then, and for good when it never does (script blocked, no answer, origin refused), ours is there and
 * leaves for Google by redirect. Never swapped under a focused or pressed button.
 */
async function googleFedcm(): Promise<void> {
  if (!fedcmButtonSupported()) return;
  const box = googleBox;
  showGoogles(false);
  box.replaceChildren();
  const ready = () => {
    if (document.activeElement !== ours) showGoogles(true);
    else ours.addEventListener("blur", () => setTimeout(ready), { once: true });
  };
  const watch = new MutationObserver(() => {
    const frame = box.querySelector("iframe");
    if (!frame) return;
    watch.disconnect();
    const sized = new ResizeObserver(() => {
      if (!frame.offsetHeight) return;
      sized.disconnect();
      ready();
    });
    sized.observe(frame);
  });
  watch.observe(box, { childList: true, subtree: true });
  const shown = await soft(() =>
    googleButton(box, async (credential, nonce) => {
      // Google's button cannot show our work, so ours comes back, busy, while the account signs in.
      showGoogles(false);
      await run(async () => signedIn(await api<SignInResult>("POST", "/auth/google", { credential, nonce, locale: lang })), ours);
      showGoogles(true);
    }),
  );
  if (!shown) watch.disconnect();
}

// Which providers are configured is in the bundle and in the page's own HTML; the lines below only matter for a build without it.
void soft(async () => {
  const cfg = await publicConfig();
  googleCell.classList.toggle("hidden", !cfg.google_client_ids.length);
  $("#apple").classList.toggle("hidden", !cfg.apple_services_id);
  if (cfg.google_client_ids.length) await googleFedcm();
});
for (const id of ["google", "apple"] as const) $(`#${id}`).addEventListener("click", () => startRedirect(id));

// Schools with their own sign-in come from the server; they join at the end of the list, so nothing above them moves.
type SsoSchool = { id: string; name: string; buttonLabel?: string; translations?: Record<string, { name?: string }> };
let schools: SsoSchool[] = [];
const drawSchools = () =>
  $("#schools").replaceChildren(
    ...schools.map((s) => {
      const a = document.createElement("a");
      a.className = "button secondary full";
      a.href = `/account/api/sso/start?school=${encodeURIComponent(s.id)}&return_to=${ret}&lang=${encodeURIComponent(lang)}`;
      a.textContent = s.buttonLabel ?? s.translations?.[lang]?.name ?? s.name;
      return a;
    }),
  );
void soft(async () => {
  schools = (await api<{ schools: SsoSchool[] }>("GET", "/sso/schools")).schools;
  drawSchools();
});

// The page is not reloaded for a language change (lib/validate.ts redraws the form's messages): redraw what this script wrote.
onLangChange(() => {
  drawContext();
  drawMsg();
  drawSchools();
  if (googleCell.classList.contains("ready")) void googleFedcm();
});
