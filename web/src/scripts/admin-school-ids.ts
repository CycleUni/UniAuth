import { fmtTime, onLangChange, t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { ApiError, api, apiBlob, errorText } from "../lib/api";
import { badge, button, el, fact, loadFailed, who } from "../lib/admin";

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
interface List {
  pendingCount: number;
  requests: Row[];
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
type Status = "pending" | "approved" | "rejected" | "cancelled";

const PATH = "/account/admin-school-ids";
const PAGE = 50;
const STATUS_KEY = { pending: "statusPending", approved: "statusApproved", rejected: "statusRejected", cancelled: "statusCancelled" } as const;
const msg = $("#msg");
const content = $("#content");
const items = $("#items");
const more = $<HTMLButtonElement>("#more");
const dlg = $<HTMLDialogElement>("#detail");
const dMsg = $("#d-msg");
const photoMsg = $("#d-photo-msg");
const img = $<HTMLImageElement>("#d-img");
const form = $<HTMLFormElement>("#d-form");
const reason = $<HTMLTextAreaElement>("#d-reason");

let rows: Row[] = [];
let pending = 0;
let filters = "";
let detail: Detail | undefined;
let photoState: "none" | "failed" | "loading" | "shown" = "none";
let imageUrl: string | undefined;
let imageFetch: AbortController | undefined;
let openId = 0; // a detail response that arrives after the dialog moved on is dropped

const statusBadge = (s: Status) => badge(t(STATUS_KEY[s]), s === "approved" ? "ok" : s === "rejected" ? "bad" : undefined);

function query(before?: number): string {
  const p = new URLSearchParams({ limit: String(PAGE) });
  for (const [key, id] of [["status", "f-status"], ["region", "f-region"], ["school", "f-school"]] as const) {
    const v = $<HTMLInputElement>(`#${id}`).value.trim();
    if (v) p.set(key, v);
  }
  if (before !== undefined) p.set("before", String(before));
  return p.toString();
}

function renderList(): void {
  items.replaceChildren();
  if (!rows.length) items.append(el("p", t("listEmpty"), "muted empty"));
  for (const r of rows) {
    const text = el("div");
    text.append(
      el("strong", r.studentNumber),
      el("span", who(r.user), "meta"),
      el("span", t("reqSummary", { school: r.schoolId, region: r.regionCode, time: fmtTime(r.createdAt) }), "meta"),
    );
    const side = el("div", undefined, "actions");
    side.append(statusBadge(r.status), button(t("view"), () => openDetail(r.id)));
    const row = el("div", undefined, "row");
    row.append(text, side);
    items.append(row);
  }
  $("#pending-count").textContent = t("pendingCount", { count: pending });
}

async function load(append = false): Promise<void> {
  try {
    if (!append) filters = query();
    const before = append ? rows[rows.length - 1]?.createdAt : undefined;
    const res = await api<List>("GET", `/admin/student-id-requests?${append ? query(before) : filters}`);
    pending = res.pendingCount;
    rows = append ? [...rows, ...res.requests] : res.requests;
    more.hidden = res.requests.length < PAGE;
    content.hidden = false;
    show(msg, "");
    renderList();
  } catch (e) {
    loadFailed(e, msg, content, PATH);
  }
}

// ── detail ──

function renderDetail(): void {
  const d = detail;
  if (!d) return;
  const facts = $("#d-facts");
  facts.replaceChildren();
  fact(facts, t("detailUser"), who(d.user));
  fact(facts, t("detailStudentNumber"), d.studentNumber);
  fact(facts, t("detailSchool"), `${d.schoolName} (${d.schoolId}), ${d.regionCode}`);
  fact(facts, t("detailDeclared"), d.user.declaredSchoolId ?? t("detailNone"));
  fact(facts, t("filterStatus"), statusBadge(d.status));
  fact(facts, t("detailSubmitted"), fmtTime(d.createdAt));
  if (d.reviewedAt) fact(facts, t("detailReviewed"), fmtTime(d.reviewedAt));
  if (d.rejectReason) fact(facts, t("detailRejectReason"), d.rejectReason);
  const prev = d.previousRequests.map((p) => el("div", `${t(STATUS_KEY[p.status])}, ${p.student_number}, ${p.school_id}, ${fmtTime(p.created_at)}`));
  fact(facts, t("detailPrevious"), ...(prev.length ? prev : [t("detailNone")]));
  const others = d.otherAccountsSameStudentNumber.map((o) => el("div", `${who({ displayName: o.display_name, email: o.email })}, ${t(STATUS_KEY[o.status])}, ${fmtTime(o.created_at)}`));
  fact(facts, t("detailOthers"), ...(others.length ? others : [t("detailNone")]));
  form.hidden = d.status !== "pending";
  renderPhoto();
}

function renderPhoto(): void {
  img.alt = t("imageAlt");
  img.hidden = photoState !== "shown";
  photoMsg.textContent = photoState === "none" ? t("imageNone") : photoState === "failed" ? t("imageFailed") : photoState === "loading" ? t("working") : "";
}

function closeDetail(): void {
  openId++;
  imageFetch?.abort();
  imageFetch = undefined;
  img.removeAttribute("src");
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = undefined;
  detail = undefined;
  photoState = "none";
}

async function openDetail(id: string): Promise<void> {
  const mine = ++openId;
  detail = undefined;
  photoState = "loading";
  $("#d-facts").replaceChildren();
  show(dMsg, "");
  reason.value = "";
  form.hidden = true;
  renderPhoto();
  dlg.showModal();
  let d: Detail;
  try {
    d = await api<Detail>("GET", `/admin/student-id-requests/${encodeURIComponent(id)}`);
  } catch (e) {
    if (mine === openId) {
      photoState = "failed";
      renderPhoto();
      show(dMsg, errorText(e), "error");
    }
    return;
  }
  if (mine !== openId) return;
  detail = d;
  photoState = d.hasImage ? "loading" : "none";
  renderDetail();
  if (!d.hasImage) return;
  imageFetch = new AbortController();
  try {
    // Audited on the server at every read; fetched with the session cookie and never cached, so the photo exists only as this blob.
    const blob = await apiBlob(`/admin/student-id-requests/${encodeURIComponent(id)}/image`, imageFetch.signal);
    if (mine !== openId) return;
    imageUrl = URL.createObjectURL(blob);
    img.src = imageUrl;
    photoState = "shown";
  } catch {
    if (mine !== openId) return;
    photoState = "failed";
  }
  renderPhoto();
}

async function decide(run: () => Promise<unknown>, done: string): Promise<void> {
  const buttons = dlg.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  try {
    await run();
    dlg.close();
    await load();
    show(msg, done, "ok");
  } catch (e) {
    show(dMsg, errorText(e), "error");
    if (e instanceof ApiError && e.code === "school.errAlreadyDecided") void load(); // the queue behind the dialog is stale
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

$("#d-approve").addEventListener("click", () => {
  if (!detail || !confirm(t("approveConfirm"))) return;
  const id = detail.id;
  void decide(() => api("POST", `/admin/student-id-requests/${encodeURIComponent(id)}/approve`), t("approvedDone"));
});
form.addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!detail) return;
  const why = reason.value.trim();
  if (!why) return show(dMsg, t("reasonRequired"), "error");
  const id = detail.id;
  void decide(() => api("POST", `/admin/student-id-requests/${encodeURIComponent(id)}/reject`, { reason: why }), t("rejectedDone"));
});
$("#d-close").addEventListener("click", () => dlg.close());
dlg.addEventListener("close", closeDetail);
$("#filters").addEventListener("submit", (ev) => {
  ev.preventDefault();
  void load();
});
more.addEventListener("click", () => void load(true));
onLangChange(() => {
  show(msg, ""); // a result or error line is in the old language
  show(dMsg, "");
  renderList();
  renderDetail();
  renderPhoto();
});
await load();
