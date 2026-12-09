import { $, api, errorText, show, t } from "/account/app.js";

const q = new URLSearchParams(location.search);
try {
  await api("POST", "/auth/email/verify", {
    id: q.get("id") ?? "",
    token: q.get("token") ?? "",
  });
  show($("#msg"), t("done"));
} catch (e) {
  show($("#msg"), errorText(e), "error");
}
