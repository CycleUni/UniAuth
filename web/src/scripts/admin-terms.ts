import "../i18n/runtime";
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
const fmt = (ms?: number) => (ms ? new Date(ms).toLocaleString() : "—");
const NAMES: Record<string, string> = { cycleuni: "CycleUni", unibooks: "UniBooks", unicou: "UniCou" };

async function load(): Promise<void> {
  let terms: TermsDoc[];
  try {
    ({ terms } = await api<{ terms: TermsDoc[] }>("GET", "/admin/terms"));
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return goto(`/account/login?return=${encodeURIComponent("/account/admin-terms")}`);
    return show(msg, e instanceof ApiError && e.status === 403 ? "需要管理員權限" : errorText(e), "error");
  }
  const list = $("#list");
  list.replaceChildren();
  for (const d of terms) {
    const box = document.createElement("section");
    const h = document.createElement("h2");
    h.textContent = `${NAMES[d.document]}：${d.current}`;
    const stat = document.createElement("p");
    stat.textContent = `目前版本已同意 ${d.accepted} / ${d.activeUsers} 位使用者`;
    const form = document.createElement("form");
    form.className = "stack";
    const version = document.createElement("input");
    version.placeholder = "新版本（例如 2027-01-01）";
    version.required = true;
    version.maxLength = 32;
    const note = document.createElement("input");
    note.placeholder = "變更說明（選填）";
    note.maxLength = 500;
    const submit = document.createElement("button");
    submit.textContent = "發布新版本";
    form.append(version, note, submit);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!confirm(`發布後所有人下次登入都必須重新同意 ${NAMES[d.document]} 的新版本。確定發布？`)) return;
      try {
        await api("POST", `/admin/terms/${d.document}`, {
          version: version.value.trim(),
          note: note.value.trim() || undefined,
        });
        await load();
        show(msg, "已發布", "ok");
      } catch (e) {
        show(msg, errorText(e), "error");
      }
    });
    const hist = document.createElement("ul");
    for (const v of d.history) {
      const li = document.createElement("li");
      li.textContent = `${v.version}　${fmt(v.publishedAt)}${v.note ? `　${v.note}` : ""}`;
      hist.append(li);
    }
    box.append(h, stat, form, hist);
    list.append(box);
  }
}
await load();
