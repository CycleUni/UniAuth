import { t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { goto } from "../lib/session";

const msg = $("#msg");
const q = new URLSearchParams(location.search);
$("#form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("POST", "/auth/password/reset", {
      id: q.get("id") ?? "",
      token: q.get("token") ?? "",
      password: $<HTMLInputElement>("#password").value,
    });
    show(msg, t("done"), "ok");
    setTimeout(() => goto("/account/login"), 1200);
  } catch (e) {
    show(msg, errorText(e), "error");
  }
});
