import { lang, t } from "../i18n/runtime";
import { validateForm } from "../lib/validate";
import { $, busy, show, stale } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { showSent } from "../lib/sent";
import { startTurnstile } from "../lib/turnstile";
import { leaveIfSignedIn } from "../lib/guest";

leaveIfSignedIn();

const msg = $("#msg");
// Keep the sign-in's way back to the product (return) on the links back to sign-in.
const ret = new URLSearchParams(location.search).get("return");
if (ret) for (const id of ["#login", "#back"]) $<HTMLAnchorElement>(id).href = `/account/login?return=${encodeURIComponent(ret)}`;
// Wired before the Turnstile script loads, so an early or failed load never falls back to a plain form submit.
const token = startTurnstile($("#ts"));
$("#form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm($("#form"))) return;
  const email = $<HTMLInputElement>("#email").value.trim();
  // The answer is the same whether the address has an account, so the text says "if" (no account is revealed).
  // The page language is only a fallback: the recipient's stored preference decides the mail language server-side.
  const send = () => api<{ schoolPassword?: boolean }>("POST", "/auth/password/forgot", { email, turnstile: token(), locale: lang });
  void busy($<HTMLButtonElement>("#submit"), t("working"), async () => {
    try {
      stale(msg);
      const { schoolPassword } = await send();
      $("#sent-school").hidden = !schoolPassword;
      showSent({ textKey: "forgotSent", email, resend: send, renew: token.renew });
    } catch (e) {
      show(msg, errorText(e), "error");
    }
  });
});
