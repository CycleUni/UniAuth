import { fmtTime, lang, onLangChange, t } from "../i18n/runtime";
import { joinClauses } from "@web/i18n/format";
import { $, act, ask, bar, button, drawer, el, fact, failNote, reasonDialog, say, stamp, val, who } from "../lib/dom";
import { ApiError, api, apiBlob } from "../lib/api";
import { listPage, onFilter } from "../lib/listpage";
import { begin, pendingInNav, viewSchool } from "../lib/shell";
import { regionsFor } from "../lib/perm";
import { detailDrawer, type DetailView } from "../lib/detail";
import { STATUS_KEY, oneSchool, regionFilter, statusBadge, type Status } from "../lib/views";

// Shapes: api/src/services/school-review.ts (listStudentIdRequests, getStudentIdRequest).
interface Row {
  id: string;
  regionCode: string;
  schoolId: string;
  studentNumber: string;
  status: Status;
  createdAt: number;
  user: { id: string; email: string; displayName: string };
}
interface Detail {
  id: string;
  regionCode: string;
  schoolId: string;
  schoolName: string;
  studentNumber: string;
  status: Status;
  rejectReason: string;
  hasImage: boolean;
  createdAt: number;
  reviewedAt: number | null;
  user: { id: string; email: string | null; displayName: string | null; declaredSchoolId: string | null };
  previousRequests: { id: string; status: Status; student_number: string; school_id: string; created_at: number }[];
  otherAccountsSameStudentNumber: { id: string; status: Status; created_at: number; email: string; display_name: string }[];
}

const PAGE = 50;
const list = listPage<Row, number>({
  more: $<HTMLButtonElement>("#more"),
  cols: () => [
    { key: "colSubmitted", w: "date", cell: (r) => stamp(r.createdAt) },
    { key: "colUser", title: (r) => r.user.displayName || r.user.email, subs: (r) => [r.user.email] },
    { key: "detailStudentNumber", cell: (r) => el("code", r.studentNumber) },
    { key: "detailSchool", cell: (r) => `${r.schoolId} (${r.regionCode})` },
    { key: "colState", w: "state", at: "corner", cell: (r) => statusBadge(r.status) },
  ],
  key: (r) => r.id,
  open: (r) => {
    panel.from(r.id);
    void view.open(r);
  },
  async load(query, before) {
    const p = new URLSearchParams(query);
    p.set("limit", String(PAGE));
    if (before) p.set("before", before);
    const { pendingCount, requests: rows } = await api<{ pendingCount: number; requests: Row[] }>("GET", `/admin/student-id-requests?${p}`);
    pendingInNav(pendingCount);
    return { rows, next: rows.length < PAGE ? null : String(rows[rows.length - 1]!.createdAt), extra: pendingCount };
  },
  // The server counts what waits in everything the person reaches, which is not what one school's page shows.
  count: (v) => (viewSchool() ? (v.rows?.length ? t(v.next === null ? "listCount" : "listCountMore", { count: v.rows.length }) : "") : t("pendingCount", { count: v.extra ?? 0 })),
});

list.prepare();
const me = await begin("student-ids");
const school = viewSchool();
const regionOf = school ? oneSchool() : regionFilter(regionsFor(me, "student_id.review"), $("#scope-notice"));
const panel = drawer();
const view = detailDrawer<Row, Detail>(panel, { key: (r) => r.id, load: (id) => api<Detail>("GET", `/admin/student-id-requests/${encodeURIComponent(id)}`), draw: drawDetail });

function search(): Promise<void> {
  const p = new URLSearchParams();
  if (val("f-status")) p.set("status", val("f-status"));
  if (regionOf()) p.set("region", regionOf());
  const asked = school ?? val("f-school");
  if (asked) p.set("school", asked);
  return list.start(p.toString());
}

// ── the photo ──
// Audited on the server at every read, so it is asked for once per opened request (again only when the person presses Retry); fetched
// with the session cookie and never cached, so it exists only as this blob, for as long as the drawer shows it.

const photo = el("div", undefined, "photo");
let photoOf: string | undefined; // the request whose photo is asked for or shown
let photoUrl: string | undefined;
let photoFetch: AbortController | undefined;

function dropPhoto(): void {
  photoFetch?.abort();
  photoFetch = undefined;
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photoUrl = undefined;
  photoOf = undefined;
  photo.replaceChildren();
}

async function loadPhoto(id: string): Promise<void> {
  dropPhoto();
  photoOf = id;
  const mine = (photoFetch = new AbortController());
  photo.className = "photo loading";
  let blob: Blob;
  try {
    blob = await apiBlob(`/admin/student-id-requests/${encodeURIComponent(id)}/image`, mine.signal);
  } catch {
    if (mine !== photoFetch) return;
    photo.className = "photo none";
    const text = el("p", t("imageFailed"));
    text.setAttribute("role", "alert");
    text.append(" ", button(t("retry"), () => void loadPhoto(id)));
    return photo.replaceChildren(text);
  }
  if (mine !== photoFetch) return;
  const img = el("img");
  img.alt = t("imageAlt");
  img.src = photoUrl = URL.createObjectURL(blob);
  photo.className = "photo";
  photo.replaceChildren(img);
}

// ── the drawer ──

function drawDetail(v: DetailView<Row, Detail>): void {
  const body = panel.body;
  const { seed, detail: d } = v;
  if (photoOf !== v.key) dropPhoto();
  body.setAttribute("aria-busy", String(v.status === "loading"));
  const facts = el("dl", undefined, "facts");
  fact(facts, t("detailUser"), who(d?.user ?? seed.user));
  fact(facts, t("detailStudentNumber"), el("strong", seed.studentNumber));
  fact(facts, t("detailSchool"), d ? `${d.schoolName} (${d.schoolId}), ${d.regionCode}` : `${seed.schoolId} (${seed.regionCode})`);
  if (v.status === "failed")
    return body.replaceChildren(
      facts,
      failNote(v.error, () => {
        void view.reload();
        $("#drawer-close").focus(); // the button is gone now
      }),
    );
  fact(facts, t("detailDeclared"), d ? (d.user.declaredSchoolId ?? t("detailNone")) : bar());
  fact(facts, t("filterStatus"), statusBadge(d?.status ?? seed.status));
  fact(facts, t("detailSubmitted"), fmtTime(seed.createdAt));
  if (d?.reviewedAt) fact(facts, t("detailReviewed"), fmtTime(d.reviewedAt));
  if (d?.rejectReason) fact(facts, t("detailRejectReason"), d.rejectReason);
  const prev = d?.previousRequests.map((p) => el("div", joinClauses(lang, [t(STATUS_KEY[p.status]), p.student_number, p.school_id, fmtTime(p.created_at)])));
  fact(facts, t("detailPrevious"), ...(!prev ? [bar()] : prev.length ? prev : [t("detailNone")]));
  const others = d?.otherAccountsSameStudentNumber.map((o) => el("div", joinClauses(lang, [who({ displayName: o.display_name, email: o.email }), t(STATUS_KEY[o.status]), fmtTime(o.created_at)])));
  fact(facts, t("detailOthers"), ...(!others ? [bar()] : others.length ? others : [t("detailNone")]));

  const parts: Node[] = [];
  if (!d) {
    const note = el("p", t("listLoading"), "sr-only");
    note.setAttribute("role", "status");
    parts.push(note);
    photo.className = "photo loading";
  }
  if (others?.length) parts.push(el("p", t("othersWarn", { count: others.length }), "notice warn"));
  parts.push(facts, el("h3", t("detailImage")), photo);
  if (d && !d.hasImage) {
    photo.className = "photo none";
    photo.replaceChildren(el("p", t("imageNone"), "muted"));
  }
  if ((d ?? seed).status === "pending") parts.push(decision(d));
  body.replaceChildren(...parts);
  if (d?.hasImage && photoOf !== d.id) void loadPhoto(d.id);
}

/** Approve or reject, in reach at the foot of the drawer; not before the request itself is there to look at. */
function decision(d: Detail | undefined): HTMLElement {
  const actions = el("div", undefined, "actions dock");
  const approve = button(t("approve"), async () => {
    if (!d || !(await ask(t("approve"), t("approveConfirm"), t("approve"), false))) return;
    await act(
      approve,
      async () => {
        try {
          await api("POST", `/admin/student-id-requests/${encodeURIComponent(d.id)}/approve`);
        } catch (e) {
          stale(e);
          throw e;
        }
        decided(d.id, "approved", t("approvedDone"));
      },
      undefined,
      [refuse],
    );
  }, "");
  const refuse = button(t("reject"), () => {
    if (!d) return;
    target = d;
    rejection.open(t("rejectConfirm", { user: d.user.email ?? "" }));
  }, "danger");
  approve.disabled = refuse.disabled = !d;
  actions.append(approve, refuse);
  return actions;
}

let target: Detail | undefined;
const rejection = reasonDialog(
  "reject",
  async (reason) => {
    const d = target;
    if (!d) return undefined;
    try {
      await api("POST", `/admin/student-id-requests/${encodeURIComponent(d.id)}/reject`, { reason });
    } catch (e) {
      stale(e);
      throw e;
    }
    return () => decided(d.id, "rejected", t("rejectedDone"));
  },
  () => t("reasonRequired"),
);

/** Someone else decided it first: the queue behind the drawer is out of date. */
function stale(e: unknown): void {
  if (e instanceof ApiError && e.code === "school.errAlreadyDecided") void list.reload();
}

/** The decided request leaves a list of pending ones (or changes its state), and the drawer closes if it still shows that request. */
function decided(id: string, status: Status, done: string): void {
  if (view.current()?.key === id) panel.close();
  const filter = new URLSearchParams(list.query()).get("status");
  list.edit((rows, pending) => {
    const left = Math.max(0, (pending ?? 1) - 1);
    pendingInNav(left);
    return { rows: filter && filter !== status ? rows.filter((r) => r.id !== id) : rows.map((r) => (r.id === id ? { ...r, status } : r)), extra: left };
  });
  say(done);
}

panel.dlg.addEventListener("close", () => {
  if (!panel.dlg.open) dropPhoto();
});
onFilter(search);
onLangChange(() => view.redraw());
await search();
