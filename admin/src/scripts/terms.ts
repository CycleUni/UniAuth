import { fmtTime, onLangChange, t } from "../i18n/runtime";
import { $, ask, el, show } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";

interface TermsDoc {
  document: string;
  current: string;
  accepted: number;
  activeUsers: number;
  history: { version: string; publishedAt?: number; note?: string | null }[];
}

const me = await begin("terms.read");
const canPublish = can(me, "terms.publish");
const msg = $("#msg");
const NAMES: Record<string, string> = { cycleuni: "CycleUni", unibooks: "UniBooks", unicou: "UniCou" };

async function load(): Promise<void> {
  let terms: TermsDoc[];
  try {
    ({ terms } = await api<{ terms: TermsDoc[] }>("GET", "/admin/terms"));
  } catch (e) {
    return show(msg, errorText(e), "error");
  }
  const list = $("#list");
  list.replaceChildren();
  for (const d of terms) {
    const name = NAMES[d.document] ?? d.document;
    const box = el("section", undefined, "card");
    box.append(el("h2", t("adminHead", { name, version: d.current })), el("p", t("adminStat", { accepted: d.accepted, total: d.activeUsers }), "muted"));
    if (canPublish) {
      const form = el("form", undefined, "stack");
      const version = el("input");
      version.placeholder = t("adminVersion");
      version.setAttribute("aria-label", t("adminVersion"));
      version.required = true;
      version.maxLength = 32;
      const note = el("input");
      note.placeholder = t("adminNote");
      note.setAttribute("aria-label", t("adminNote"));
      note.maxLength = 500;
      form.append(version, note, el("button", t("adminPublish")));
      form.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        if (!(await ask(t("adminPublish"), t("adminConfirm", { name }), t("adminPublish"), false))) return;
        try {
          await api("POST", `/admin/terms/${d.document}`, { version: version.value.trim(), note: note.value.trim() || undefined });
          await load();
          show(msg, t("adminPublished"), "ok");
        } catch (e) {
          show(msg, errorText(e), "error");
        }
      });
      box.append(form);
    }
    const hist = el("ul", undefined, "history");
    for (const v of d.history) hist.append(el("li", [v.version, fmtTime(v.publishedAt), v.note].filter(Boolean).join(" - ")));
    box.append(hist);
    list.append(box);
  }
}
onLangChange(() => {
  show(msg, "");
  void load();
});
await load();
