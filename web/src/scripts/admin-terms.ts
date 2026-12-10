import { fmtTime, onLangChange, t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { ApiError, api, errorText } from "../lib/api";
import { goto } from "../lib/session";

interface TermsDoc {
  document: string;
  current: string;
  accepted: number;
  activeUsers: number;
  history: { version: string; publishedAt?: number; note?: string }[];
}

const msg = $("#msg");
const NAMES: Record<string, string> = { cycleuni: "CycleUni", unibooks: "UniBooks", unicou: "UniCou" };

async function load(): Promise<void> {
  let terms: TermsDoc[];
  try {
    ({ terms } = await api<{ terms: TermsDoc[] }>("GET", "/admin/terms"));
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return goto(`/account/login?return=${encodeURIComponent("/account/admin-terms")}`);
    return show(msg, e instanceof ApiError && e.status === 403 ? t("adminNeeded") : errorText(e), "error");
  }
  show(msg, "");
  const list = $("#list");
  list.replaceChildren();
  for (const d of terms) {
    const box = document.createElement("section");
    const h = document.createElement("h2");
    h.textContent = t("adminHead", { name: NAMES[d.document], version: d.current });
    const stat = document.createElement("p");
    stat.textContent = t("adminStat", { accepted: d.accepted, total: d.activeUsers });
    const form = document.createElement("form");
    form.className = "stack";
    const version = document.createElement("input");
    version.placeholder = t("adminVersion");
    version.setAttribute("aria-label", t("adminVersion"));
    version.required = true;
    version.maxLength = 32;
    const note = document.createElement("input");
    note.placeholder = t("adminNote");
    note.setAttribute("aria-label", t("adminNote"));
    note.maxLength = 500;
    const submit = document.createElement("button");
    submit.textContent = t("adminPublish");
    form.append(version, note, submit);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!confirm(t("adminConfirm", { name: NAMES[d.document] }))) return;
      try {
        await api("POST", `/admin/terms/${d.document}`, {
          version: version.value.trim(),
          note: note.value.trim() || undefined,
        });
        await load();
        show(msg, t("adminPublished"), "ok");
      } catch (e) {
        show(msg, errorText(e), "error");
      }
    });
    const hist = document.createElement("ul");
    hist.className = "history";
    for (const v of d.history) {
      const li = document.createElement("li");
      li.textContent = [v.version, fmtTime(v.publishedAt), v.note].filter(Boolean).join(" - ");
      hist.append(li);
    }
    box.append(h, stat, form, hist);
    list.append(box);
  }
}
onLangChange(() => load());
await load();
