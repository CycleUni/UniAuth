import { fmtTime, lang, onLangChange, t } from "../i18n/runtime";
import { joinClauses } from "@web/i18n/format";
import { $, ask, el, show } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";

// api/src/services/admin.ts: SETTINGS (the two keys the API accepts).
interface Setting {
  key: string;
  value: string;
  updatedAt: number;
}
const LABEL: Record<string, string> = { "signup.paused": "settingSignupPaused", "username.cooldown_days": "settingCooldown" };

const me = await begin("settings.read");
const canWrite = can(me, "settings.write");
const msg = $("#msg");

async function load(): Promise<void> {
  let settings: Setting[];
  try {
    ({ settings } = await api<{ settings: Setting[] }>("GET", "/admin/settings"));
  } catch (e) {
    return show(msg, errorText(e), "error");
  }
  const box = $("#items");
  box.replaceChildren();
  for (const s of settings) {
    const card = el("form", undefined, "card stack");
    card.append(el("h2", t(LABEL[s.key] ?? s.key)), el("p", joinClauses(lang, [s.key, t("settingUpdated", { time: fmtTime(s.updatedAt) })]), "muted"));
    let input: HTMLInputElement | HTMLSelectElement;
    if (s.key === "signup.paused") {
      input = el("select");
      for (const [v, k] of [["0", "settingOff"], ["1", "settingOn"]] as const) {
        const o = el("option", t(k));
        o.value = v;
        input.append(o);
      }
    } else {
      input = el("input");
      (input as HTMLInputElement).inputMode = "numeric";
      (input as HTMLInputElement).pattern = "\\d{1,3}";
    }
    input.value = s.value;
    input.disabled = !canWrite;
    input.setAttribute("aria-label", t(LABEL[s.key] ?? s.key));
    card.append(input);
    if (canWrite) {
      card.append(el("button", t("save")));
      card.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        if (s.key === "signup.paused" && input.value === "1" && !(await ask(t("settingPauseTitle"), t("settingPauseConfirm"), t("settingPauseTitle")))) return;
        try {
          await api("PUT", `/admin/settings/${encodeURIComponent(s.key)}`, { value: input.value });
          await load();
          show(msg, t("saved"), "ok");
        } catch (e) {
          show(msg, errorText(e), "error");
        }
      });
    }
    box.append(card);
  }
}
onLangChange(() => {
  show(msg, "");
  void load();
});
await load();
