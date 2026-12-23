import { lang, t } from "../i18n/runtime";
import { validateForm } from "../lib/validate";
import { $, busy, show, stale } from "../lib/dom";
import { api, errorText } from "../lib/api";

const msg = $("#msg");
const q = new URLSearchParams(location.search);
$("#form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm($("#form"))) return;
  void busy($<HTMLButtonElement>("#submit"), t("working"), async () => {
    try {
      stale(msg);
      await api("POST", "/auth/password/reset", {
        id: q.get("id") ?? "",
        token: q.get("token") ?? "",
        password: $<HTMLInputElement>("#password").value,
        // Only stored when this reset claims a never-confirmed account; a confirmed account keeps its preference.
        locale: lang,
      });
      // The result replaces the form: the link is spent, so there is nothing left to submit. Every session ended (server side).
      show(msg, "");
      $("#form").hidden = true;
      $("#done").hidden = false;
      $("#done-title").focus();
    } catch (e) {
      show(msg, errorText(e), "error");
    }
  });
});
