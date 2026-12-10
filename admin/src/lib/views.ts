// Pieces several pages draw the same way.
import { fmtTime, t } from "../i18n/runtime";
import { badge, code, el, table, type Tone } from "./dom";

export interface AuditEvent {
  id: string;
  at: number;
  actorId: string | null;
  actorKind: string;
  clientId: string | null;
  action: string;
  targetId: string | null;
  detail: unknown;
}

const short = (id: string | null): string => (id ? (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id) : "");

/** The audit list: when, what, who did it, to whom, with the detail as compact JSON. */
export function auditTable(events: AuditEvent[]): HTMLElement {
  if (!events.length) return el("p", t("listEmpty"), "empty");
  return table<AuditEvent>(
    [
      { key: "colTime", nowrap: true, cell: (e) => fmtTime(e.at) },
      { key: "colAction", cell: (e) => code(e.action) },
      {
        key: "colActor",
        cell: (e) => {
          const d = el("div");
          d.append(e.actorId ? code(short(e.actorId)) : el("span", e.actorKind), el("span", e.clientId ? `${e.actorKind}, ${e.clientId}` : e.actorKind, "sub"));
          return d;
        },
      },
      { key: "colTarget", cell: (e) => (e.targetId ? code(short(e.targetId)) : "") },
      { key: "colDetail", cell: (e) => (e.detail ? code(JSON.stringify(e.detail).slice(0, 160)) : "") },
    ],
    events,
  );
}

export const STATUS_KEY = { pending: "statusPending", approved: "statusApproved", rejected: "statusRejected", cancelled: "statusCancelled" } as const;
export const METHOD_KEY = { email: "methodEmail", google: "methodGoogle", staff: "methodStaff", student_id: "methodStudentId" } as const;
export type Status = keyof typeof STATUS_KEY;

export const statusBadge = (s: Status): HTMLElement => badge(t(STATUS_KEY[s]), s === "approved" ? "ok" : s === "rejected" ? "bad" : s === "pending" ? "warn" : undefined);
export const stateBadge = (key: string, tone?: Tone): HTMLElement => badge(t(key), tone);

/**
 * The region filter of a region-scoped list. A person with global scope types a region code (or leaves it empty); a person with
 * region scope gets a select of exactly their regions (the API refuses any other with admin.errRegionForbidden). Returns a
 * function that reads the chosen region ("" = all that they may see) and tells the scope in the page's notice line.
 */
export function regionFilter(regions: string[] | null, notice: HTMLElement): () => string {
  const slot = document.getElementById("f-region") as HTMLSelectElement;
  if (regions === null) {
    const input = el("input");
    input.id = "f-region";
    input.maxLength = 8;
    input.autocomplete = "off";
    slot.replaceWith(input);
    return () => input.value.trim().toUpperCase();
  }
  const all = el("option", t("filterAllMyRegions"));
  all.value = "";
  slot.append(all);
  for (const r of regions) {
    const o = el("option", r);
    o.value = r;
    slot.append(o);
  }
  notice.hidden = false;
  notice.textContent = regions.length ? t("scopeNotice", { regions: regions.join(", ") }) : t("scopeNone");
  return () => slot.value;
}
