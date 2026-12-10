import { fmtTime, onLangChange, t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { badge, button, el, loadFailed, who } from "../lib/admin";

// Shape: api/src/services/school-review.ts (listSchoolVerifications).
interface Row {
  id: string;
  user: { id: string; email: string; displayName: string };
  regionCode: string;
  schoolId: string;
  method: "email" | "google" | "staff" | "student_id";
  verifiedAt: number;
  expiresAt: number | null;
  active: boolean;
  revokedAt: number | null;
  revokedReason: string | null;
  createdAt: number;
}

const PATH = "/account/admin-school-verifications";
const PAGE = 50;
const METHOD_KEY = { email: "methodEmail", google: "methodGoogle", staff: "methodStaff", student_id: "methodStudentId" } as const;
const msg = $("#msg");
const content = $("#content");
const items = $("#items");
const more = $<HTMLButtonElement>("#more");
const dlg = $<HTMLDialogElement>("#revoke");
const dMsg = $("#revoke-msg");
const reason = $<HTMLTextAreaElement>("#revoke-reason");

let rows: Row[] = [];
let filters = "";
let target: Row | undefined;

function query(before?: number): string {
  const p = new URLSearchParams({ limit: String(PAGE) });
  for (const [key, id] of [["active", "f-active"], ["user", "f-user"], ["region", "f-region"], ["school", "f-school"]] as const) {
    const v = $<HTMLInputElement>(`#${id}`).value.trim();
    if (v) p.set(key, v);
  }
  if (before !== undefined) p.set("before", String(before));
  return p.toString();
}

function renderList(): void {
  items.replaceChildren();
  if (!rows.length) items.append(el("p", t("listEmpty"), "muted empty"));
  for (const v of rows) {
    const expired = v.active && v.expiresAt !== null && v.expiresAt < Date.now();
    const text = el("div");
    text.append(
      el("strong", t("verSummary", { school: v.schoolId, region: v.regionCode, method: t(METHOD_KEY[v.method]) })),
      el("span", who(v.user), "meta"),
      el("span", t("verDates", { verified: fmtTime(v.verifiedAt), expires: fmtTime(v.expiresAt) }), "meta"),
    );
    if (!v.active) text.append(el("span", t("verRevokedAt", { time: fmtTime(v.revokedAt), reason: v.revokedReason ?? "" }), "meta"));
    const side = el("div", undefined, "actions");
    side.append(badge(t(!v.active ? "stateRevoked" : expired ? "stateExpired" : "stateActive"), !v.active || expired ? "bad" : "ok"));
    if (v.active) side.append(button(t("revoke"), () => openRevoke(v), "danger small"));
    const row = el("div", undefined, "row");
    row.append(text, side);
    items.append(row);
  }
}

async function load(append = false): Promise<void> {
  try {
    if (!append) filters = query();
    const before = append ? rows[rows.length - 1]?.createdAt : undefined;
    const res = await api<{ verifications: Row[] }>("GET", `/admin/school-verifications?${append ? query(before) : filters}`);
    rows = append ? [...rows, ...res.verifications] : res.verifications;
    more.hidden = res.verifications.length < PAGE;
    content.hidden = false;
    show(msg, "");
    renderList();
  } catch (e) {
    loadFailed(e, msg, content, PATH);
  }
}

function renderRevoke(): void {
  if (target)
    $("#revoke-text").textContent = t("revokeConfirm", { user: who(target.user), school: target.schoolId, region: target.regionCode });
}
function openRevoke(v: Row): void {
  target = v;
  reason.value = "";
  show(dMsg, "");
  renderRevoke();
  dlg.showModal();
}

$("#revoke-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!target) return;
  const why = reason.value.trim();
  if (!why) return show(dMsg, t("reasonRequired"), "error");
  const ok = $<HTMLButtonElement>("#revoke-ok");
  ok.disabled = true;
  try {
    await api("POST", `/admin/school-verifications/${encodeURIComponent(target.id)}/revoke`, { reason: why });
    dlg.close();
    await load();
    show(msg, t("revokedDone"), "ok");
  } catch (e) {
    show(dMsg, errorText(e), "error");
  } finally {
    ok.disabled = false;
  }
});
$("#revoke-cancel").addEventListener("click", () => dlg.close());
dlg.addEventListener("close", () => (target = undefined));
$("#filters").addEventListener("submit", (ev) => {
  ev.preventDefault();
  void load();
});
more.addEventListener("click", () => void load(true));
onLangChange(() => {
  show(msg, "");
  show(dMsg, "");
  renderList();
  renderRevoke();
});
await load();
