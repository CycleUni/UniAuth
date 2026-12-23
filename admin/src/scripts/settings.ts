import { fmtTime, lang, onLangChange, t } from "../i18n/runtime";
import { joinClauses } from "@web/i18n/format";
import { $, act, ask, bar, el, failNote, hush, say, show } from "../lib/dom";
import { api } from "../lib/api";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";

// api/src/services/admin.ts: SETTINGS (the two keys the API accepts).
interface Setting {
  key: string;
  value: string;
  updatedAt: number;
}
const LABEL: Record<string, string> = { "signup.paused": "settingSignupPaused", "username.cooldown_days": "settingCooldown" };
const box = $("#items");
let settings: Setting[] = [];
let canWrite = false;
/** What was chosen but not saved, per setting: kept when the page is drawn again. */
const drafts = new Map<string, string>();

function line(s: Setting): HTMLElement {
  const form = el("form", undefined, "setting");
  const id = `set-${s.key}`;
  const text = el("div");
  const label = el("label", t(LABEL[s.key] ?? s.key));
  label.htmlFor = id;
  text.append(label, el("span", joinClauses(lang, [s.key, t("settingUpdated", { time: fmtTime(s.updatedAt) })]), "sub"));
  let input: HTMLInputElement | HTMLSelectElement;
  if (s.key === "signup.paused") {
    input = el("select");
    for (const [v, k] of [["0", "settingOff"], ["1", "settingOn"]] as const) input.append(new Option(t(k), v));
  } else {
    input = el("input");
    input.type = "text";
    input.inputMode = "numeric";
    input.pattern = "\\d{1,3}";
    input.required = true;
    input.autocomplete = "off";
  }
  input.id = id;
  input.value = drafts.get(s.key) ?? s.value;
  input.disabled = !canWrite;
  const control = el("div", undefined, "control");
  control.append(input);
  form.append(text, control);
  if (!canWrite) return form;
  const save = el("button", t("save"));
  const err = el("p", undefined, "msg");
  err.setAttribute("role", "alert");
  control.append(save);
  form.append(err);
  // Nothing to save until it differs from what is stored
  const sync = () => {
    save.disabled = input.value === s.value;
    if (save.disabled) drafts.delete(s.key);
    else drafts.set(s.key, input.value);
  };
  sync();
  form.addEventListener("input", sync);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const value = input.value;
    if (value === s.value) return;
    if (s.key === "signup.paused" && value === "1" && !(await ask(t("settingPauseTitle"), t("settingPauseConfirm"), t("settingPauseTitle")))) return;
    show(err, "");
    let saved = false;
    await act(
      save,
      async () => {
        await api("PUT", `/admin/settings/${encodeURIComponent(s.key)}`, { value });
        saved = true;
      },
      (why) => show(err, why, "error"),
    );
    if (!saved) return;
    // Only this line is drawn again: another one may hold a value not saved yet.
    const now = { ...s, value, updatedAt: Date.now() };
    settings = settings.map((x) => (x.key === s.key ? now : x));
    if (input.value === value) drafts.delete(s.key);
    const next = line(now);
    form.replaceWith(next);
    $(`[id="${id}"]`, next).focus();
    say(t("saved"));
  });
  return form;
}

function frame(...lines: Node[]): void {
  const wrap = el("div", undefined, "settings");
  wrap.append(...lines);
  box.replaceChildren(wrap);
}
function wait(): void {
  frame(
    ...Object.values(LABEL).map((key) => {
      const row = el("div", undefined, "setting");
      const text = el("div");
      const sub = el("span", undefined, "sub");
      sub.append(bar());
      text.append(el("label", t(key)), sub);
      const control = el("div", undefined, "control");
      const input = el("input");
      input.disabled = true;
      const save = el("button", t("save"));
      save.disabled = true;
      control.append(input, save);
      row.append(text, control);
      row.inert = true;
      return row;
    }),
  );
}

async function load(): Promise<void> {
  box.setAttribute("aria-busy", "true");
  try {
    ({ settings } = await api<{ settings: Setting[] }>("GET", "/admin/settings"));
    frame(...settings.map(line));
  } catch (e) {
    box.replaceChildren(
      failNote(e, () => {
        wait();
        void load();
      }),
    );
  }
  box.setAttribute("aria-busy", "false");
}

wait();
canWrite = can(await begin("settings.read"), "settings.write");
onLangChange(() => {
  hush();
  if (settings.length) frame(...settings.map(line));
});
await load();
