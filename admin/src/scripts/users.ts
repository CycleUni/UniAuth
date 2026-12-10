import { fmtTime, onLangChange, t } from "../i18n/runtime";
import { $, badge, button, code, drawer, el, emptyNote, fact, reasonDialog, show, table, who } from "../lib/dom";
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

const me = await begin("users", "users.read");
const msg = $("#msg");
const items = $("#items");
const panel = drawer();
let rows: Row[] | undefined;
let open: { id: string; detail: Detail } | undefined;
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
    rows = (await api<{ users: Row[] }>("GET", `/admin/users?q=${encodeURIComponent(q)}`)).users;
    show(msg, "");
    renderList();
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
  fact(facts, t("userSecurity"), [u.has_password ? t("password") : "", t("userPasskeys", { count: passkeys.length }), u.passkey_required ? t("passkeyRequired") : ""].filter(Boolean).join(", "));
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
  section("userIdentities", list(identities.map((i) => [i.provider, i.school_id, i.email].filter(Boolean).join(", "))));
  section("userProducts", list(products.map((p) => `${p.client_id}, ${t("lastActive", { time: fmtTime(p.last_seen_at) })}`)));
  section("userConsents", list(consents.map((c) => `${c.document} ${c.version}, ${fmtTime(c.accepted_at)}`)));
  section("userAudit", auditTable(audit.map((a) => ({ id: a.id, at: a.at, actorId: a.actor_id, actorKind: "", clientId: null, action: a.action, targetId: null, detail: a.detail_json ? JSON.parse(a.detail_json) : null }) satisfies AuditEvent)));

  if (can(me, "users.lock") && !deleted && u.id !== me.user.id) {
    const actions = el("div", undefined, "actions");
    if (u.is_active) actions.append(button(t("lock"), () => lock.open(t("lockConfirm", { user: String(u.email) })), "danger"));
    else actions.append(button(t("unlock"), () => void unlockUser(String(u.id)), "secondary"));
    body.append(el("h3", t("userActions")), actions);
  }
  $("#drawer-title").textContent = t("userDetail");
}

async function openDetail(id: string): Promise<void> {
  try {
    open = { id, detail: await api<Detail>("GET", `/admin/users/${encodeURIComponent(id)}`) };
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

async function unlockUser(id: string): Promise<void> {
  if (!confirm(t("unlockConfirm"))) return;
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
  }
  show(msg, done, "ok");
}

$("#filters").addEventListener("submit", (ev) => {
  ev.preventDefault();
  void search();
});
panel.dlg.addEventListener("close", () => (open = undefined));
onLangChange(() => {
  show(msg, "");
  renderList();
  renderDetail();
});
