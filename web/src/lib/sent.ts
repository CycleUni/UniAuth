// The result state that replaces a form once a mail is on its way (sign-up, forgot password): the card's title becomes
// "Check your email", the form's fields and button go away (so nothing invites a second submit), and the card offers a resend after a
// cooldown and the way back to sign-in. The Turnstile widget is done and goes away too; it comes back with a new check shortly before
// the resend is offered, which needs a fresh token from it.
import { onLangChange, t } from "../i18n/runtime";
import { maskEmail } from "./school-view";
import { $, busy, cooldown, show } from "./dom";
import { errorText } from "./api";

/** Seconds before a resend is offered; the server also caps mails per address per hour (docs/09). */
export const RESEND_AFTER = 60;
/** Seconds before that at which the human check starts again, so it is usually solved when the button can be pressed. */
const RENEW_BEFORE = 5;

export function showSent(o: {
  textKey: "registerSent" | "forgotSent";
  email: string;
  resend: () => Promise<unknown>;
  /** Gets a new human check ready (the getter's `renew` in lib/turnstile.ts). */
  renew: () => void;
}): void {
  const title = document.querySelector<HTMLElement>(".auth-card h1");
  if (title) {
    title.dataset.t = "checkEmail";
    title.textContent = t("checkEmail");
  }
  $("#fields").hidden = true;
  $("#submit").classList.add("hidden");
  document.querySelector("#links")?.classList.add("hidden");
  const drawText = () => ($("#sent-text").textContent = t(o.textKey, { email: maskEmail(o.email) || o.email }));
  drawText();
  onLangChange(drawText);
  $("#sent").hidden = false;
  const msg = $("#msg");
  show(msg, "");
  const resend = $<HTMLButtonElement>("#resend");
  const check = $("#ts");
  const wait = () => {
    check.hidden = true;
    setTimeout(() => {
      check.hidden = false; // first: a challenge may need the person, and must not start out of sight
      o.renew();
    }, (RESEND_AFTER - RENEW_BEFORE) * 1000);
    cooldown(resend, RESEND_AFTER, (seconds) => t("resendIn", { seconds }), () => t("resend"));
  };
  wait();
  resend.onclick = () =>
    busy(resend, t("working"), async () => {
      try {
        show(msg, "");
        await o.resend();
        show(msg, t("resent"), "ok");
      } catch (e) {
        show(msg, errorText(e), "error");
      }
    }).then(() => {
      if (msg.classList.contains("ok")) wait();
    });
  // Focus moves to the new title, so a screen reader reads the result and the keyboard continues from there.
  if (title) {
    title.tabIndex = -1;
    title.focus();
  }
}
