import { fmtTime, lang, onLangChange, t } from "../i18n/runtime";
import { joinClauses, joinList } from "@web/i18n/format";
import { httpsUrl } from "@web/lib/restriction-view";
import { $, ask, badge, button, code, drawer, el, emptyNote, fact, reasonDialog, show, table, who } from "../lib/dom";
import { ApiError, api, errorText } from "../lib/api";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";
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

const me = await begin("users.read");
const msg = $("#msg");
const items = $("#items");
const panel = drawer();
let rows: Row[] | undefined;
let open: { id: string; detail: Detail; sanctions: Sanction[] | undefined } | undefined;
let liftTarget: Sanction | undefined;
// What the add form held when the drawer last drew, so a language change redraws without losing typed text.
let draft: Record<string, string> = {};
let loadedQuery = "";

const stateOf = (r: Row) => (r.deleted ? badge(t("userDeleted"), "bad") : r.isActive ? badge(t("stateActive"), "ok") : badge(t("userLocked"), "bad"));

function renderList(): void {
  items.replaceChildren();
  if (!rows) return;
  if (!rows.length) return void items.append(emptyNote());
  items.append(
    table<Row>(
      [
        {
          key: "colUser",
          cell: (r) => {
            const d = el("div");
            d.append(el("strong", r.displayName), el("span", r.email, "sub"), ...(r.username ? [el("span", `@${r.username}`, "sub")] : []));
            return d;
          },
        },
        { key: "colState", nowrap: true, cell: (r) => stateOf(r) },
        { key: "colLastLogin", nowrap: true, cell: (r) => fmtTime(r.lastLoginAt) },
        { key: "colCreated", nowrap: true, cell: (r) => fmtTime(r.createdAt) },
      ],
      rows,
      (r) => void openDetail(r.id),
    ),
  );
}

async function search(): Promise<void> {
  const q = ($("#q") as HTMLInputElement).value.trim();
  if (q.length < 2) return show(msg, t("usersTooShort"), "error");
  try {
    loadedQuery = q;
    due = undefined;
    rows = (await api<{ users: Row[] }>("GET", `/admin/users?q=${encodeURIComponent(q)}`)).users;
    show(msg, "");
    renderList();
  } catch (e) {
    show(msg, errorText(e), "error");
  }
}

interface DueBan {
  id: string;
  userId: string;
  email: string;
  reasonCode: string;
  startsAt: number;
  reviewedAt: number | null;
}
let due: DueBan[] | undefined;

/** Permanent bans not reviewed for two years (api/src/services/sanctions.ts BAN_REVIEW_INTERVAL). */
function renderDue(): void {
  if (!due) return;
  items.replaceChildren();
  if (!due.length) return void items.append(el("p", t("banDueEmpty"), "muted"));
  items.append(
    table<DueBan>(
      [
        { key: "colUser", cell: (r) => el("span", r.email) },
        { key: "colReason", nowrap: true, cell: (r) => el("span", reasonText(r.reasonCode)) },
        { key: "colSince", nowrap: true, cell: (r) => fmtTime(r.startsAt) },
        { key: "sanctionReviewedAt", nowrap: true, cell: (r) => (r.reviewedAt ? fmtTime(r.reviewedAt) : t("sanctionNeverReviewed")) },
      ],
      due,
      (r) => void openDetail(r.userId),
    ),
  );
}

async function loadDue(): Promise<void> {
  try {
    due = (await api<{ bans: DueBan[] }>("GET", "/admin/sanctions/review-due")).bans;
    rows = undefined;
    loadedQuery = "";
    show(msg, "");
    renderDue();
  } catch (e) {
    show(msg, errorText(e), "error");
  }
}

function renderDetail(): void {
  if (!open) return;
  const { user: u, identities, passkeys, products, consents, sessions, audit } = open.detail;
  const body = panel.body;
  body.replaceChildren();
  const facts = el("dl", undefined, "facts");
  const deleted = u.deleted_at !== null;
  fact(facts, t("colUser"), who({ displayName: String(u.display_name), email: String(u.email) }));
  fact(facts, "ID", code(String(u.id)));
  fact(facts, t("colState"), deleted ? badge(t("userDeleted"), "bad") : u.is_active ? badge(t("stateActive"), "ok") : badge(t("userLocked"), "bad"));
  if (!u.is_active && u.lock_reason) fact(facts, t("userLockReason"), String(u.lock_reason));
  fact(facts, t("userEmailState"), u.email_verified_at ? t("emailVerified") : t("emailUnverified"));
  if (u.username) fact(facts, t("username"), `@${u.username}`);
  fact(facts, t("language"), String(u.locale ?? ""));
  fact(facts, t("userSecurity"), joinList(lang, [u.has_password ? t("password") : "", t("userPasskeys", { count: passkeys.length }), u.passkey_required ? t("passkeyRequired") : ""]));
  fact(facts, t("userSessions"), String(sessions));
  fact(facts, t("colLastLogin"), fmtTime(u.last_login_at as number | null));
  fact(facts, t("colCreated"), fmtTime(u.created_at as number));
  if (u.is_platform_admin) fact(facts, t("userStaff"), badge(t("role_platform_admin"), "warn"));
  body.append(facts);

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
  if (!deleted) body.append(el("h3", t("sanctionsTitle")), sanctionsPanel(u, open.sanctions));
  section("userIdentities", list(identities.map((i) => [i.provider, i.school_id, i.email].filter(Boolean).join(", "))));
  section("userProducts", list(products.map((p) => joinClauses(lang, [p.client_id, t("lastActive", { time: fmtTime(p.last_seen_at) })]))));
  section("userConsents", list(consents.map((c) => joinClauses(lang, [`${c.document} ${c.version}`, fmtTime(c.accepted_at)]))));
  section("userAudit", auditTable(audit.map((a) => ({ id: a.id, at: a.at, actorId: a.actor_id, actorKind: "", clientId: null, action: a.action, targetId: null, detail: a.detail_json ? JSON.parse(a.detail_json) : null }) satisfies AuditEvent)));

  if (can(me, "users.lock") && !deleted && u.id !== me.user.id) {
    const actions = el("div", undefined, "actions");
    // The old shortcut lifts security locks only; with nothing but a ban or suspension in force it would only answer "conflict".
    const shortcutLifts = !open.sanctions || !open.sanctions.some((x) => x.inForce) || open.sanctions.some((x) => x.inForce && x.kind === "security_lock");
    if (u.is_active) actions.append(button(t("lock"), () => lock.open(t("lockConfirm", { user: String(u.email) })), "danger"));
    else if (shortcutLifts) actions.append(button(t("unlock"), () => void unlockUser(String(u.id)), "secondary"));
    if (actions.children.length) body.append(el("h3", t("userActions")), actions);
  }
  $("#drawer-title").textContent = t("userDetail");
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
      actions.append(
        button(t("sanctionReview"), () => {
          api("POST", `/admin/sanctions/${encodeURIComponent(x.id)}/review`)
            .then(() => refresh(t("sanctionReviewedDone")))
            .catch((e: unknown) => show(msg, errorText(e), "error"));
        }, "small"),
      );
    }
    actions.append(button(t("sanctionLift"), () => { liftTarget = x; lift.open(t("sanctionLiftConfirm", { user: String(u.email), kind: kindText(x.kind) })); }, "danger small"));
    card.append(actions);
  }
  return card;
}

function sanctionsPanel(u: Record<string, string | number | null>, list: Sanction[] | undefined): HTMLElement {
  const box = el("div", undefined, "sanctions");
  if (!list) box.append(el("p", t("sanctionsLoadFailed"), "msg error"));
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
  const details = el("details", undefined, "sanction-add");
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
    submit.disabled = true;
    api("POST", `/admin/users/${encodeURIComponent(String(u.id))}/sanctions`, body)
      .then(() => {
        draft = {};
        return refresh(t("sanctionCreated"));
      })
      .catch((e: unknown) => {
        show(fail, errorText(e), "error");
        submit.disabled = false;
      });
  });
  details.append(form);
  return details;
}

async function openDetail(id: string): Promise<void> {
  try {
    const [detail, sanctions] = await Promise.all([
      api<Detail>("GET", `/admin/users/${encodeURIComponent(id)}`),
      api<{ sanctions: Sanction[] }>("GET", `/admin/users/${encodeURIComponent(id)}/sanctions`).then((r) => r.sanctions, () => undefined),
    ]);
    if (open?.id !== id) draft = {};
    open = { id, detail, sanctions };
  } catch (e) {
    return show(msg, errorText(e), "error");
  }
  renderDetail();
  if (!panel.dlg.open) panel.open();
}

const lock = reasonDialog(
  "lock",
  async (reason) => {
    if (!open) return;
    await api("POST", `/admin/users/${encodeURIComponent(open.id)}/lock`, { reason });
    await refresh(t("lockedDone"));
  },
  errorText,
  () => t("reasonRequired"),
);

const lift = reasonDialog(
  "lift",
  async (reason) => {
    if (!liftTarget) return;
    await api("POST", `/admin/sanctions/${encodeURIComponent(liftTarget.id)}/lift`, { reason });
    await refresh(t("sanctionLiftedDone"));
  },
  errorText,
  () => t("reasonRequired"),
);

async function unlockUser(id: string): Promise<void> {
  if (!(await ask(t("unlock"), t("unlockConfirm"), t("unlock"), false))) return;
  try {
    await api("POST", `/admin/users/${encodeURIComponent(id)}/unlock`);
    await refresh(t("unlockedDone"));
  } catch (e) {
    show(msg, errorText(e), "error");
    if (e instanceof ApiError) panel.body.prepend(el("p", errorText(e), "msg error"));
  }
}

async function refresh(done: string): Promise<void> {
  if (open) await openDetail(open.id);
  if (loadedQuery) {
    ($("#q") as HTMLInputElement).value = loadedQuery;
    await search();
  } else if (due) await loadDue();
  show(msg, done, "ok");
}

const dueButton = $("#due") as HTMLButtonElement;
dueButton.hidden = !can(me, "users.ban");
dueButton.addEventListener("click", () => void loadDue());
$("#filters").addEventListener("submit", (ev) => {
  ev.preventDefault();
  void search();
});
panel.dlg.addEventListener("close", () => {
  open = undefined;
  draft = {};
});
onLangChange(() => {
  show(msg, "");
  if (due) renderDue();
  else renderList();
  renderDetail();
});
