import { onLangChange, t } from "../i18n/runtime";
import { $, el, show } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { begin } from "../lib/shell";
import { can, regionsFor, scopeText, type Me } from "../lib/perm";
import { auditTable, type AuditEvent } from "../lib/views";

const me = await begin(null);

/** Unknown until the count arrives (or when it failed): the card then shows a placeholder bar, never a false 0. */
let pending: number | undefined;
let events: AuditEvent[] | undefined;

function draw(who: Me): void {
  const roles = $("#roles");
  roles.replaceChildren();
  if (!who.roles.length) roles.append(el("li", t("dashNoRoles")));
  for (const r of who.roles) roles.append(el("li", [t(`role_${r.role}`), scopeText(r)].filter(Boolean).join(": ")));
  if (can(who, "student_id.review")) {
    $("#card-pending").hidden = pending === undefined; // a failed count is reported in #msg, not shown as a number
    $("#pending-number").textContent = pending === undefined ? "" : String(pending);
    const regions = regionsFor(who, "student_id.review");
    $("#pending-scope").textContent = regions === null ? t("scopeAllRegions") : t("scopeRegions", { regions: regions.join(", ") });
  }
  if (events) {
    $("#recent").replaceChildren(auditTable(events));
    $("#audit-section").hidden = false;
  }
}

{
  // The card is there at once with a placeholder (the CSS draws a bar while the number is empty); the number fills it in.
  if (can(me, "student_id.review")) $("#card-pending").hidden = false;
  const jobs: Promise<unknown>[] = [];
  if (can(me, "student_id.review"))
    jobs.push(api<{ pendingCount: number }>("GET", "/admin/student-id-requests?limit=1&status=pending").then((r) => void (pending = r.pendingCount)));
  if (can(me, "audit.read")) jobs.push(api<{ events: AuditEvent[] }>("GET", "/admin/audit?limit=8").then((r) => void (events = r.events)));
  const results = await Promise.allSettled(jobs);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) show($("#msg"), errorText(failed.reason), "error");
  draw(me);
  onLangChange(() => draw(me));
}
