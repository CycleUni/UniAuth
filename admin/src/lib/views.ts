// Pieces several pages draw the same way.
import { onLangChange, t } from "../i18n/runtime";
import { badge, breakable, code, el, emptyNote, stamp, table, type Column } from "./dom";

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

const short = (id: string): string => (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);
const cut = (text: string): string => (text.length > 160 ? `${text.slice(0, 160)}…` : text);

/** An account or row id: short, whole in the tooltip; with `only` a button that filters the list by it. */
function idCell(id: string, labelKey: string, only?: (id: string) => unknown): HTMLElement {
  if (!only) {
    const c = code(short(id));
    c.title = id;
    return c;
  }
  const b = el("button", undefined, "id-link");
  b.type = "button";
  b.title = t(labelKey, { id });
  b.setAttribute("aria-label", b.title);
  b.append(code(short(id)));
  b.addEventListener("click", () => void only(id));
  return b;
}

/** What an event says besides who and what: one "name value" pair after another, as the server wrote them. */
function detailCell(detail: unknown): Node | string {
  if (detail === null || detail === undefined || detail === "") return "";
  if (typeof detail !== "object" || Array.isArray(detail)) return code(cut(JSON.stringify(detail)));
  const box = el("div", undefined, "pairs");
  for (const [name, value] of Object.entries(detail)) {
    const pair = el("span");
    pair.append(el("span", name, "k"), " ", cut(typeof value === "string" ? value : JSON.stringify(value)));
    box.append(pair);
  }
  return box.childElementCount ? box : "";
}

/** The audit list: when, what, who did it, to whom, and the detail. `only` lets an id filter the list (the audit page). */
export const auditColumns = (only?: { actor(id: string): unknown; target(id: string): unknown }): Column<AuditEvent>[] => [
  { key: "colTime", w: "date", at: "corner", cell: (e) => stamp(e.at) },
  { key: "colAction", at: "title", cell: (e) => breakable(e.action) },
  {
    key: "colActor",
    cell: (e) => {
      const d = el("div");
      const kind = [e.actorKind, e.clientId].filter(Boolean).join(", ");
      if (e.actorId) d.append(idCell(e.actorId, "auditOnlyActor", only?.actor));
      if (kind) d.append(el("span", kind, e.actorId ? "sub" : undefined));
      return d.childElementCount ? d : "";
    },
  },
  { key: "colTarget", cell: (e) => (e.targetId ? idCell(e.targetId, "auditOnlyTarget", only?.target) : "") },
  { key: "colDetail", w: "wide", cell: (e) => detailCell(e.detail) },
];
export function auditTable(events: AuditEvent[]): HTMLElement {
  return events.length ? table<AuditEvent>(auditColumns(), events, (e) => e.id) : emptyNote();
}

export const STATUS_KEY = { pending: "statusPending", approved: "statusApproved", rejected: "statusRejected", cancelled: "statusCancelled" } as const;
export const METHOD_KEY = { email: "methodEmail", google: "methodGoogle", staff: "methodStaff", student_id: "methodStudentId" } as const;
export type Status = keyof typeof STATUS_KEY;

export const statusBadge = (s: Status): HTMLElement => badge(t(STATUS_KEY[s]), s === "approved" ? "ok" : s === "rejected" ? "bad" : s === "pending" ? "warn" : undefined);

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
  const words = () => {
    all.textContent = t("filterAllMyRegions");
    notice.textContent = regions.length ? t("scopeNotice", { regions: regions.join(", ") }) : t("scopeNone");
  };
  words();
  onLangChange(words);
  notice.hidden = false;
  slot.setAttribute("aria-describedby", notice.id); // it stands under the list, where its coming moves nothing
  return () => slot.value;
}

/** A page about one school needs neither filter: the school is the address's. Returns the region choice, which is none. */
export function oneSchool(): () => string {
  for (const id of ["f-region", "f-school"]) document.getElementById(id)?.closest(".field")?.remove();
  return () => "";
}
