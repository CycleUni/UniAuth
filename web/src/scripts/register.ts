import { lang, onLangChange, t } from "../i18n/runtime";
import { validateForm } from "../lib/validate";
import { $, busy, show, stale } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { composeName } from "../lib/names";
import { applyProduct, clientOfReturn, productOfReturn } from "../lib/products";
import { showSent } from "../lib/sent";
import { startTurnstile } from "../lib/turnstile";
import { leaveIfSignedIn } from "../lib/guest";

leaveIfSignedIn();

const msg = $("#msg");
const ret = new URLSearchParams(location.search).get("return");
if (ret) {
  $<HTMLAnchorElement>("#login").href = `/account/login?return=${encodeURIComponent(ret)}`;
  $<HTMLAnchorElement>("#back").href = `/account/login?return=${encodeURIComponent(ret)}`;
}
applyProduct(ret ? clientOfReturn(ret) : undefined);
const product = ret ? productOfReturn(ret) : undefined;
if (product) $("#context").classList.remove("hidden");
document.documentElement.classList.remove("for-product"); // boot.js kept the line's room until here
const drawContext = () => void (product && ($("#context").textContent = t("signInToProduct", { product })));
drawContext();
onLangChange(drawContext);
// Wired before the Turnstile script loads, so an early or failed load never falls back to a plain form submit.
const token = startTurnstile($("#ts"));
$("#form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm($("#form"))) return;
  // The same request again is the resend: the server answers alike for every address and sends a fresh link (docs/00 §9).
  // The password typed twice is only compared on the page (validateForm); one goes out.
  const body = {
    email: $<HTMLInputElement>("#email").value.trim(),
    password: $<HTMLInputElement>("#password").value,
    display_name: composeName($<HTMLInputElement>("#given").value, $<HTMLInputElement>("#family").value),
    given_name: $<HTMLInputElement>("#given").value.trim(),
    family_name: $<HTMLInputElement>("#family").value.trim(),
    // The page language: a new account stores it and the confirmation mail is sent in it.
    locale: lang,
  };
  const send = () => api("POST", "/auth/register", { ...body, turnstile: token() });
  void busy($<HTMLButtonElement>("#submit"), t("working"), async () => {
    try {
      stale(msg);
      await send();
      showSent({ textKey: "registerSent", email: body.email, resend: send, renew: token.renew });
    } catch (e) {
      show(msg, errorText(e), "error");
    }
  });
});
