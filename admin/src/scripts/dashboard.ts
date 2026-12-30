import { onLangChange, t } from "../i18n/runtime";
import { $, bar, el, failNote, skeletonTable } from "../lib/dom";
import { api } from "../lib/api";
import { begin, pendingInNav } from "../lib/shell";
import { regionsFor, scopeText } from "../lib/perm";
import { platformAllows } from "../lib/menu";
import { auditColumns, auditTable, type AuditEvent } from "../lib/views";

/** Each part of the page loads by itself: a bar or a table's shape, then the answer, or why not with its own retry. */
type Part<T> = { state: "loading" } | { state: "failed"; error: unknown } | { state: "ready"; value: T };
let pending: Part<number> = { state: "loading" };
let recent: Part<AuditEvent[]> = { state: "loading" };

const SHOWN = 8;
const box = $("#recent");
const number = $("#pending-number");
const pendingBox = $("#pending");

function drawPending(): void {
  pendingBox.parentElement!.querySelector(".fail")?.remove();
  pendingBox.hidden = pending.state === "failed";
  if (pending.state === "failed") pendingBox.after(failNote(pending.error, loadPending));
  else if (pending.state === "ready") number.textContent = String(pending.value);
  else number.replaceChildren(bar());
}
function drawRecent(): void {
  box.setAttribute("aria-busy", String(recent.state === "loading"));
  if (recent.state === "failed") box.replaceChildren(failNote(recent.error, loadRecent));
  else box.replaceChildren(recent.state === "loading" ? skeletonTable(auditColumns(), SHOWN) : auditTable(recent.value));
}
drawRecent(); // the cards have their bars in the page itself

const me = await begin("dashboard");
const reviewer = platformAllows(me, { perm: "student_id.review", regions: true });
const auditor = platformAllows(me, { perm: "audit.read" });

async function loadPending(): Promise<void> {
  pending = { state: "loading" };
  drawPending();
  try {
    pending = { state: "ready", value: (await api<{ pendingCount: number }>("GET", "/admin/student-id-requests?limit=1&status=pending")).pendingCount };
    pendingInNav(pending.value);
  } catch (error) {
    pending = { state: "failed", error };
  }
  drawPending();
}
async function loadRecent(): Promise<void> {
  recent = { state: "loading" };
  drawRecent();
  try {
    recent = { state: "ready", value: (await api<{ events: AuditEvent[] }>("GET", `/admin/audit?limit=${SHOWN}`)).events };
  } catch (error) {
    recent = { state: "failed", error };
  }
  drawRecent();
}
function drawWho(): void {
  $("#roles").replaceChildren(...(me.roles.length ? me.roles.map((r) => el("li", [t(`role_${r.role}`), scopeText(r)].filter(Boolean).join(": "))) : [el("li", t("dashNoRoles"))]));
  if (!reviewer) return;
  const regions = regionsFor(me, "student_id.review");
  $("#pending-scope").textContent = regions === null ? t("scopeAllRegions") : t("scopeRegions", { regions: regions.join(", ") });
}

if (me.draftsWaiting === undefined) $("#card-drafts").remove();
else {
  $("#drafts-number").textContent = String(me.draftsWaiting);
  $("#card-drafts").hidden = false;
}
if (!reviewer) $("#card-pending").remove();
if (!auditor) $("#audit-section").remove();
drawWho();
onLangChange(() => {
  drawWho();
  if (reviewer) drawPending();
  if (auditor) drawRecent();
});
await Promise.all([reviewer && loadPending(), auditor && loadRecent()]);
