import { lang, t } from "../i18n/runtime";
import { validateForm } from "../lib/validate";
import { $, busy, show, stale } from "../lib/dom";
import { api, errorText } from "../lib/api";

// Nothing is sent until the person sets the password: whoever registered this address may be somebody else, and a mail scanner that
// opens the link must not confirm anything.
const msg = $("#msg");
const q = new URLSearchParams(location.search);
$("#form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm($("#form"))) return;
  void busy($<HTMLButtonElement>("#submit"), t("working"), async () => {
    try {
      stale(msg);
      await api("POST", "/auth/email/verify", {
        id: q.get("id") ?? "",
        token: q.get("token") ?? "",
        password: $<HTMLInputElement>("#password").value,
        // Claiming an unconfirmed account stores the language it was claimed in.
        locale: lang,
      });
      show(msg, "");
      $("#form").hidden = true;
      $("#done").hidden = false;
      $("#done-title").focus();
    } catch (e) {
      show(msg, errorText(e), "error");
    }
  });
});
