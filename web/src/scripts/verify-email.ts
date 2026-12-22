import { lang, t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { api, errorText } from "../lib/api";

const q = new URLSearchParams(location.search);
try {
  await api("POST", "/auth/email/verify", {
    id: q.get("id") ?? "",
    token: q.get("token") ?? "",
    // Claiming an unconfirmed account stores the language it was claimed in.
    locale: lang,
  });
  show($("#msg"), t("emailConfirmed"), "ok");
} catch (e) {
  show($("#msg"), errorText(e), "error");
}
