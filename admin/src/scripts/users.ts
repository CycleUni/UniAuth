import { fmtTime, lang, onLangChange, t } from "../i18n/runtime";
import { joinClauses, joinList } from "@web/i18n/format";
import { httpsUrl } from "@web/lib/restriction-view";
import { $, act, ask, badge, bar, button, code, drawer, el, fact, failNote, hush, reasonDialog, say, show, stamp, who } from "../lib/dom";
import { api } from "../lib/api";
import { listPage, onFilter } from "../lib/listpage";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";
import { detailDrawer, type DetailView } from "../lib/detail";
import { auditTable, type AuditEvent } from "../lib/views";

// Shapes: api/src/services/admin.ts (searchUsers, getUserDetail).
interface Row {
  id: string;
  email: string;
  emailVerified: boolean;
  username: string | null;
  displayName: string;
  isActive: boolean;
  deleted: boolean;
  lastLoginAt: number | null;
  createdAt: number;
}
/** What a drawer can show before its request is answered: a row of the list, or only the address (the list of due bans). */
type Known = Pick<Row, "id" | "email"> & Partial<Row>;
interface Detail {
  user: Record<string, string | number | null>;
  identities: { provider: string; school_id: string | null; email: string | null; created_at: number; last_used_at: number | null }[];
  passkeys: { id: string; name: string; device_type: string; created_at: number; last_used_at: number | null }[];
  products: { client_id: string; first_seen_at: number; last_seen_at: number }[];
  consents: { document: string; version: string; accepted_at: number }[];
  sessions: number;
  audit: { id: string; at: number; action: string; actor_id: string | null; detail_json: string | null }[];
}

interface Sanction {
  id: string;
  kind: "security_lock" | "ban" | "suspension";
  reasonCode: string;
  publicNote: string | null;
  internalNote: string | null;
  appealUrl: string | null;
  startsAt: number;
  expiresAt: number | null;
  createdBy: string | null;
  liftedAt: number | null;
  liftedBy: string | null;
  liftReason: string | null;
  reviewedAt: number | null;
  inForce: boolean;
}
// A suspension never lasts longer than this; the server refuses more (api/src/services/sanctions.ts MAX_SUSPENSION).
const KIND_KEY = { security_lock: "sanctionKindLock", ban: "sanctionKindBan", suspension: "sanctionKindSuspension" } as const;
const REASON_KEY = { security: "reasonSecurity", fraud: "reasonFraud", harassment: "reasonHarassment", spam: "reasonSpam", illegal: "reasonIllegal", tos: "reasonTos", other: "reasonOther" } as const;
const kindText = (k: string): string => t((KIND_KEY as Record<string, string>)[k] ?? "sanctionKindBan");
const reasonText = (c: string): string => ((REASON_KEY as Record<string, string>)[c] ? t((REASON_KEY as Record<string, string>)[c]!) : c);

const stateOf = (r: Pick<Row, "deleted" | "isActive">) => (r.deleted ? badge(t("userDeleted"), "bad") : r.isActive ? badge(t("stateActive"), "ok") : badge(t("userLocked"), "bad"));

const dueButton = $<HTMLButtonElement>("#due");
const qField = $<HTMLInputElement>("#q");
const stateField = $<HTMLSelectElement>("#f-state");
const list = listPage<Row, { total?: number }>({
  more: $<HTMLButtonElement>("#more"),
  cols: () => [
    { key: "colUser", title: (r) => r.displayName || r.email, subs: (r) => [r.email, r.username && `@${r.username}`], lines: 3 },
    { key: "colState", w: "state", at: "corner", cell: stateOf },
    { key: "colLastLogin", w: "date", cell: (r) => stamp(r.lastLoginAt) },
    { key: "colCreated", w: "date", cell: (r) => stamp(r.createdAt) },
  ],
  key: (r) => r.id,
  open: (r) => openUser(r),
  async load(query, cursor) {
    const p = new URLSearchParams(query);
    if (cursor) p.set("cursor", cursor);
    const res = await api<{ users: Row[]; total?: number; nextCursor?: string | null }>("GET", `/admin/users?${p}`);
    // Only the first page carries the total; `more` keeps the one it has.
    return { rows: res.users, next: res.nextCursor ?? null, extra: { total: res.total } };
  },
  count: (v) => (v.extra?.total === undefined ? t("listCount", { count: v.rows?.length ?? 0 }) : t("usersCount", { shown: v.rows?.length ?? 0, total: v.extra.total })),
  idle: "usersPrompt",
});

/** Permanent bans not reviewed for two years (api/src/services/sanctions.ts BAN_REVIEW_INTERVAL): a list of its own, in place of the other. */
interface DueBan {
  id: string;
  userId: string;
  email: string;
  reasonCode: string;
  startsAt: number;
  reviewedAt: number | null;
}
const due = listPage<DueBan>({
  items: $("#due-items"),
  status: $("#due-status"),
  cols: () => [
    { key: "colUser", title: (r) => r.email, lines: 1 },
    { key: "colReason", cell: (r) => reasonText(r.reasonCode) },
    { key: "colSince", w: "date", cell: (r) => stamp(r.startsAt) },
    { key: "sanctionReviewedAt", w: "date", cell: (r) => (r.reviewedAt ? stamp(r.reviewedAt) : t("sanctionNeverReviewed")) },
  ],
  key: (r) => r.id,
  open: (r) => openUser({ id: r.userId, email: r.email }, r.id),
  load: async () => ({ rows: (await api<{ bans: DueBan[] }>("GET", "/admin/sanctions/review-due")).bans, next: null }),
  count: (v) => (v.rows?.length ? t("bansDueCount", { count: v.rows.length }) : ""),
  empty: "banDueEmpty",
});
let showsDue = false;
function drawDueButton(): void {
  dueButton.textContent = t(showsDue ? "usersBack" : "bansDue");
}

list.prepare();
const me = await begin("users.read");
// The whole list is for platform administrators; anyone else with users.read has to search (the server enforces it).
const everyone = me.roles.some((r) => r.role === "platform_admin");
const panel = drawer();
const view = detailDrawer<Known, { detail: Detail; sanctions: Sanction[] | undefined }>(panel, { key: (u) => u.id, load: loadDetail, draw: drawDetail });
let liftTarget: Sanction | undefined;
// What the add form held when the drawer last drew, so drawing again keeps typed text.
let draft: Record<string, string> = {};

function openUser(u: Known, row = u.id): void {
  panel.from(row);
  void view.open(u);
}

function search(): void {
  const q = qField.value.trim();
  if (q.length < 2 && (q !== "" || !everyone)) return list.refuse(t("usersTooShort"));
  void list.start(new URLSearchParams({ ...(q ? { q } : {}), ...(everyone && stateField.value ? { state: stateField.value } : {}) }).toString());
}

async function loadDetail(id: string): Promise<{ detail: Detail; sanctions: Sanction[] | undefined }> {
  const [detail, sanctions] = await Promise.all([
    api<Detail>("GET", `/admin/users/${encodeURIComponent(id)}`),
    api<{ sanctions: Sanction[] }>("GET", `/admin/users/${encodeURIComponent(id)}/sanctions`).then((r) => r.sanctions, () => undefined),
  ]);
  return { detail, sanctions };
}

/** The titles of the drawer's lists, in order: the skeleton shows them too, so nothing moves when the answer arrives. */
const SECTION_KEY = { identities: "userIdentities", products: "userProducts", consents: "userConsents", audit: "userAudit" } as const;

/** The facts of an account. Without `d` (still loading) whatever the row did not know is a bar. */
function factsOf(u: Known, d?: Detail): HTMLElement {
  const facts = el("dl", undefined, "facts");
  const known = <T>(v: T | undefined, text: (v: T) => string | Node): string | Node => (v === undefined ? bar() : text(v));
  fact(facts, t("colUser"), who(u));
  fact(facts, "ID", code(u.id));
  fact(facts, t("colState"), u.isActive === undefined ? bar() : stateOf({ deleted: u.deleted === true, isActive: u.isActive }));
  if (d && !d.user.is_active && d.user.lock_reason) fact(facts, t("userLockReason"), String(d.user.lock_reason));
  fact(facts, t("userEmailState"), known(u.emailVerified, (v) => (v ? t("emailVerified") : t("emailUnverified"))));
  if (u.username) fact(facts, t("username"), `@${u.username}`);
  fact(facts, t("language"), d ? String(d.user.locale ?? "") : bar());
  fact(facts, t("userSecurity"), d ? joinList(lang, [d.user.has_password ? t("password") : "", t("userPasskeys", { count: d.passkeys.length }), d.user.passkey_required ? t("passkeyRequired") : ""]) : bar());
  fact(facts, t("userSessions"), d ? String(d.sessions) : bar());
  fact(facts, t("colLastLogin"), known(u.lastLoginAt, fmtTime));
  fact(facts, t("colCreated"), known(u.createdAt, fmtTime));
  if (d?.user.is_platform_admin) fact(facts, t("userStaff"), badge(t("role_platform_admin"), "warn"));
  return facts;
}

const knownOf = (u: Detail["user"]): Row => ({
  id: String(u.id),
  email: String(u.email),
  emailVerified: u.email_verified_at !== null,
  username: u.username === null ? null : String(u.username),
  displayName: String(u.display_name),
  isActive: u.is_active === 1,
  deleted: u.deleted_at !== null,
  lastLoginAt: u.last_login_at as number | null,
  createdAt: u.created_at as number,
});

const listState = (r: Pick<Row, "deleted" | "isActive">): string => (r.deleted ? "deleted" : r.isActive ? "active" : "locked");
/** Rows an action here took out of a list filtered by state, and where they stood: undoing it puts them back. */
let left: { query: string; rows: Map<string, number> } = { query: "", rows: new Map() };

/**
 * The list behind the drawer says what the drawer says (after a lock, an unlock or a sanction), without asking for it again: the row
 * changes, and in a list filtered by state it leaves, with the total, or comes back.
 */
function syncRow(now: Row): void {
  const query = list.query();
  if (left.query !== query) left = { query, rows: new Map() };
  const wanted = new URLSearchParams(query).get("state");
  const fits = !wanted || wanted === listState(now);
  const shown = list.current().rows?.find((r) => r.id === now.id);
  if (shown && fits && listState(shown) === listState(now)) return; // as it was
  list.edit((rows, extra) => {
    const total = (by: number) => ({ total: extra?.total === undefined ? undefined : extra.total + by });
    if (shown && fits) return { rows: rows.map((r) => (r.id === now.id ? now : r)), extra };
    if (shown) {
      left.rows.set(now.id, rows.indexOf(shown));
      return { rows: rows.filter((r) => r.id !== now.id), extra: total(-1) };
    }
    const back = left.rows.get(now.id);
    if (back === undefined || !fits) return { rows, extra };
    left.rows.delete(now.id);
    return { rows: [...rows.slice(0, back), now, ...rows.slice(back)], extra: total(1) };
  });
}

function drawDetail(v: DetailView<Known, { detail: Detail; sanctions: Sanction[] | undefined }>): void {
  const body = panel.body;
  body.setAttribute("aria-busy", String(v.status === "loading"));
  if (v.detail) return renderDetail(v.detail.detail, v.detail.sanctions);
  draft = {}; // another account, or a new start: nothing typed for the last one may carry over
  panel.title.textContent = v.seed.displayName || v.seed.email;
  if (v.status === "failed") {
    const facts = el("dl", undefined, "facts");
    fact(facts, t("colUser"), who(v.seed));
    fact(facts, "ID", code(v.seed.id));
    return body.replaceChildren(
      facts,
      failNote(v.error, () => {
        void view.reload();
        $("#drawer-close").focus(); // the button is gone now
      }),
    );
  }
  const note = el("p", t("userLoading"), "sr-only");
  note.setAttribute("role", "status");
  body.replaceChildren(note, factsOf(v.seed));
  for (const key of ["sanctionsTitle", ...Object.values(SECTION_KEY)]) body.append(el("h3", t(key)), bar());
}

function renderDetail(detail: Detail, sanctions: Sanction[] | undefined): void {
  const { user: u, identities, products, consents, audit } = detail;
  const now = knownOf(u);
  const deleted = now.deleted;
  syncRow(now);
  const body = panel.body;
  panel.title.textContent = now.displayName || now.email;
  body.replaceChildren(factsOf(now, detail));

  const section = (titleKey: string, ...nodes: Node[]) => {
    body.append(el("h3", t(titleKey)));
    body.append(...nodes);
  };
  const list = (texts: string[]) => {
    if (!texts.length) return el("p", t("detailNone"), "muted");
    const ul = el("ul");
    for (const x of texts) ul.append(el("li", x));
    return ul;
  };
  if (!deleted) {
    body.append(el("h3", t("sanctionsTitle")), sanctionsPanel(u, sanctions));
  }
  section(SECTION_KEY.identities, list(identities.map((i) => [i.provider, i.school_id, i.email].filter(Boolean).join(", "))));
  section(SECTION_KEY.products, list(products.map((p) => joinClauses(lang, [p.client_id, t("lastActive", { time: fmtTime(p.last_seen_at) })]))));
  section(SECTION_KEY.consents, list(consents.map((c) => joinClauses(lang, [`${c.document} ${c.version}`, fmtTime(c.accepted_at)]))));
  section(SECTION_KEY.audit, auditTable(audit.map((a) => ({ id: a.id, at: a.at, actorId: a.actor_id, actorKind: "", clientId: null, action: a.action, targetId: null, detail: a.detail_json ? JSON.parse(a.detail_json) : null }) satisfies AuditEvent)));
  const actions = deleted ? undefined : lockActions(u, sanctions);
  if (actions) body.append(actions);
}

/** Lock or unlock, in reach at the foot of the drawer: apart from the sanction form, whose button is red too. */
function lockActions(u: Detail["user"], sanctions: Sanction[] | undefined): HTMLElement | undefined {
  if (!can(me, "users.lock") || u.id === me.user.id) return undefined;
  const actions = el("div", undefined, "actions dock");
  // The old shortcut lifts security locks only; with nothing but a ban or suspension in force it would only answer "conflict".
  const shortcutLifts = !sanctions || !sanctions.some((x) => x.inForce) || sanctions.some((x) => x.inForce && x.kind === "security_lock");
  if (u.is_active) actions.append(button(t("lock"), () => lock.open(t("lockConfirm", { user: String(u.email) })), "danger"));
  else if (shortcutLifts) {
    const b = button(t("unlock"), async () => {
      if (await ask(t("unlock"), t("unlockConfirm"), t("unlock"), false))
        await act(b, async () => {
          await api("POST", `/admin/users/${encodeURIComponent(String(u.id))}/unlock`);
          await refresh(t("unlockedDone"));
        });
    }, "secondary");
    actions.append(b);
  } else return undefined;
  return actions;
}

/** A sanction needs `users.lock` for a security lock and `users.ban` for a ban or suspension (the server checks again). */
const mayImpose = (kind: Sanction["kind"]): boolean => can(me, kind === "security_lock" ? "users.lock" : "users.ban");
const stateOfSanction = (x: Sanction): { text: string; tone?: "bad" } =>
  x.liftedAt !== null ? { text: x.liftReason === "expired" ? t("sanctionStateExpired") : t("sanctionStateLifted") } : x.inForce ? { text: t("sanctionStateActive"), tone: "bad" } : { text: t("sanctionStateExpired") };

function sanctionCard(x: Sanction, u: Record<string, string | number | null>): HTMLElement {
  const card = el("section", undefined, "sanction");
  const head = el("div", undefined, "sanction-head");
  const st = stateOfSanction(x);
  head.append(el("strong", joinClauses(lang, [kindText(x.kind), reasonText(x.reasonCode)])), badge(st.text, st.tone));
  card.append(head);
  const facts = el("dl", undefined, "facts");
  if (x.kind !== "security_lock") fact(facts, t("sanctionPublic"), x.publicNote ?? t("sanctionNoNote"));
  // Staff only: the API sends it to users.read holders and never to the person, a product or the audit trail.
  fact(facts, t("sanctionInternal"), x.internalNote ?? t("sanctionNoNote"));
  // Written by staff: only an https link is made clickable (a javascript: or data: value is shown as plain text).
  const appeal = httpsUrl(x.appealUrl);
  if (x.appealUrl && !appeal) fact(facts, t("sanctionAppeal"), x.appealUrl);
  if (appeal) {
    const a = el("a", appeal);
    a.href = appeal;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    fact(facts, t("sanctionAppeal"), a);
  }
  fact(facts, t("sanctionStarts"), fmtTime(x.startsAt));
  fact(facts, t("sanctionEnds"), x.expiresAt ? fmtTime(x.expiresAt) : t("sanctionNoEnd"));
  if (x.createdBy) fact(facts, t("sanctionBy"), code(x.createdBy));
  if (x.liftedAt !== null) fact(facts, t("sanctionLiftedAt"), joinClauses(lang, [fmtTime(x.liftedAt), x.liftReason && x.liftReason !== "expired" ? x.liftReason : ""]));
  if (x.kind === "ban" && x.liftedAt === null) fact(facts, t("sanctionReviewedAt"), x.reviewedAt ? fmtTime(x.reviewedAt) : t("sanctionNeverReviewed"));
  card.append(facts);
  if (x.liftedAt === null && x.inForce && mayImpose(x.kind) && u.id !== me.user.id) {
    const actions = el("div", undefined, "actions");
    if (x.kind === "ban") {
      const review = button(t("sanctionReview"), () =>
        act(review, async () => {
          await api("POST", `/admin/sanctions/${encodeURIComponent(x.id)}/review`);
          await refresh(t("sanctionReviewedDone"));
        }),
      );
      actions.append(review);
    }
    actions.append(button(t("sanctionLift"), () => { liftTarget = x; lift.open(t("sanctionLiftConfirm", { user: String(u.email), kind: kindText(x.kind) })); }, "danger small"));
    card.append(actions);
  }
  return card;
}

function sanctionsPanel(u: Record<string, string | number | null>, list: Sanction[] | undefined): HTMLElement {
  const box = el("div", undefined, "sanctions");
  if (!list) {
    const failed = el("div", undefined, "fail");
    const again = button(t("retry"), () => act(again, () => view.reload()), "secondary");
    failed.append(el("p", t("sanctionsLoadFailed"), "msg error"), again);
    box.append(failed);
  }
  else if (!list.length) box.append(el("p", t("sanctionsEmpty"), "muted"));
  else for (const x of list) box.append(sanctionCard(x, u));
  const kinds = (["security_lock", "ban", "suspension"] as const).filter(mayImpose);
  if (kinds.length && u.id !== me.user.id) box.append(sanctionForm(u, kinds));
  return box;
}

function field(id: string, labelKey: string, control: HTMLElement, hintKey?: string): HTMLElement {
  const wrap = el("div", undefined, "field");
  const label = el("label", t(labelKey));
  label.htmlFor = id;
  control.id = id;
  wrap.append(label, control);
  if (hintKey) wrap.append(el("p", t(hintKey), "hint"));
  return wrap;
}

function sanctionForm(u: Record<string, string | number | null>, kinds: readonly Sanction["kind"][]): HTMLElement {
  const details = el("details", undefined, "fold");
  details.open = Object.keys(draft).length > 0;
  details.append(el("summary", t("sanctionAdd")));
  const form = el("form", undefined, "stack");
  form.noValidate = true;
  const kind = el("select");
  for (const k of kinds) kind.append(new Option(kindText(k), k));
  const reason = el("select");
  const note = el("textarea");
  note.rows = 3;
  note.maxLength = 300;
  const internal = el("textarea");
  internal.rows = 3;
  internal.maxLength = 1000;
  const expires = el("input");
  expires.type = "datetime-local";
  const appeal = el("input");
  appeal.type = "url";
  appeal.maxLength = 500;
  appeal.placeholder = "https://";
  appeal.autocomplete = "off";
  const fNote = field("s-note", "sanctionPublicNote", note, "sanctionPublicNoteHint");
  const fExpires = field("s-expires", "sanctionExpiry", expires, "sanctionExpiryHint");
  const fAppeal = field("s-appeal", "sanctionAppealUrl", appeal);
  const lockHint = el("p", t("sanctionLockHint"), "hint");
  const fail = el("p", undefined, "msg");
  fail.setAttribute("role", "alert");
  // Only what applies to the kind is shown: a lock has no public text, a suspension alone has an end.
  const sync = () => {
    const k = kind.value;
    reason.replaceChildren(...Object.keys(REASON_KEY).filter((c) => (c === "security") === (k === "security_lock")).map((c) => new Option(reasonText(c), c)));
    fNote.hidden = fAppeal.hidden = k === "security_lock";
    fExpires.hidden = k !== "suspension";
    lockHint.hidden = k !== "security_lock";
  };
  kind.addEventListener("change", sync);
  const submit = el("button", t("sanctionCreate"), "danger");
  submit.type = "submit";
  form.append(field("s-kind", "sanctionKind", kind), field("s-reason", "sanctionReason", reason), lockHint, fNote, field("s-internal", "sanctionInternalNote", internal), fExpires, fAppeal, fail, submit);
  const saved = draft;
  if (saved.kind && kinds.includes(saved.kind as Sanction["kind"])) kind.value = saved.kind;
  sync();
  if (saved.reason) reason.value = saved.reason;
  note.value = saved.note ?? "";
  internal.value = saved.internal ?? "";
  expires.value = saved.expires ?? "";
  appeal.value = saved.appeal ?? "";
  const keep = () => (draft = { kind: kind.value, reason: reason.value, note: note.value, internal: internal.value, expires: expires.value, appeal: appeal.value });
  form.addEventListener("input", keep);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const k = kind.value as Sanction["kind"];
    const body: Record<string, unknown> = { kind: k, reasonCode: reason.value };
    if (k !== "security_lock") {
      if (!note.value.trim()) return show(fail, t("sanctionNoteRequired"), "error");
      body.publicNote = note.value.trim();
      if (appeal.value.trim()) body.appealUrl = appeal.value.trim();
    }
    if (internal.value.trim()) body.internalNote = internal.value.trim();
    if (k === "suspension") {
      const end = expires.value ? new Date(expires.value).getTime() : NaN;
      if (Number.isNaN(end)) return show(fail, t("sanctionExpiryRequired"), "error");
      body.expiresAt = end;
    }
    if (!(await ask(t("sanctionCreate"), t("sanctionConfirm", { user: String(u.email), kind: kindText(k) }), t("sanctionCreate")))) return;
    show(fail, "");
    await act(
      submit,
      async () => {
        await api("POST", `/admin/users/${encodeURIComponent(String(u.id))}/sanctions`, body);
        if (view.current()?.key === u.id) draft = {};
        await refresh(t("sanctionCreated"));
      },
      (text) => (form.isConnected ? show(fail, text, "error") : say(text, "error")),
    );
  });
  details.append(form);
  return details;
}

const lock = reasonDialog(
  "lock",
  async (reason) => {
    const open = view.current();
    if (!open) return undefined;
    await api("POST", `/admin/users/${encodeURIComponent(open.key)}/lock`, { reason });
    return () => refresh(t("lockedDone"));
  },
  () => t("reasonRequired"),
);

const lift = reasonDialog(
  "lift",
  async (reason) => {
    const x = liftTarget;
    if (!x) return undefined;
    await api("POST", `/admin/sanctions/${encodeURIComponent(x.id)}/lift`, { reason });
    return () => refresh(t("sanctionLiftedDone"));
  },
  () => t("reasonRequired"),
);

/** After an action on the person in the drawer: say so, and read them again (the list follows, syncRow). */
async function refresh(done: string): Promise<void> {
  say(done);
  await Promise.all([view.reload(), showsDue ? due.reload() : undefined]);
}

dueButton.hidden = !can(me, "users.ban");
dueButton.addEventListener("click", () => {
  showsDue = !showsDue;
  hush();
  drawDueButton();
  $("#all").hidden = showsDue;
  $("#due-view").hidden = !showsDue;
  if (showsDue) void due.start("");
});
onFilter(search);
onLangChange(() => {
  drawDueButton();
  view.redraw();
});
if (everyone) search();
else {
  $("#f-state-field").remove();
  list.redraw();
}
