import { fmtTime, onLangChange, t } from "../i18n/runtime";
import { $, ask, badge, button, el, emptyNote, show, table, val, who } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";

// Shapes: api/src/services/staff.ts (listStaff, roleCatalogue).
type ScopeType = "global" | "region" | "school";
interface Grant {
  id: string;
  role: string;
  scopeType: ScopeType;
  scopeValue: string;
  grantedBy: string | null;
  createdAt: number | null;
  user: { id: string; email: string; displayName: string };
}
interface RoleDef {
  role: string;
  product: string | null;
  scopes: ScopeType[];
  permissions: string[];
}
interface School {
  id: string;
  regionCode: string;
  name: string;
}
interface UserHit {
  id: string;
  email: string;
  displayName: string;
}

const me = await begin("staff.read");
const canManage = can(me, "staff.manage");
const canSearch = can(me, "users.read");
const msg = $("#msg");
const dlg = $<HTMLDialogElement>("#grant");
const gMsg = $("#grant-msg");
let roles: RoleDef[] = [];
let grants: Grant[] = [];
let schools: School[] | undefined;

const roleLabel = (r: string) => t(`role_${r}`);
const scopeLabel = (g: { scopeType: ScopeType; scopeValue: string }) => (g.scopeType === "global" ? t("scopeGlobal") : `${t(g.scopeType === "region" ? "scopeRegion" : "scopeSchool")}: ${g.scopeValue}`);

function renderFilter(): void {
  const sel = $<HTMLSelectElement>("#f-role");
  const keep = sel.value;
  sel.replaceChildren();
  const all = el("option", t("filterAll"));
  all.value = "";
  sel.append(all);
  for (const r of roles) {
    const o = el("option", roleLabel(r.role));
    o.value = r.role;
    sel.append(o);
  }
  sel.value = keep;
}

function renderList(): void {
  const box = $("#items");
  box.replaceChildren();
  if (!grants.length) return void box.append(emptyNote());
  box.append(
    table<Grant>(
      [
        {
          key: "colUser",
          cell: (g) => {
            const d = el("div");
            d.append(el("strong", g.user.displayName), el("span", g.user.email, "sub"));
            return d;
          },
        },
        {
          key: "staffRole",
          cell: (g) => {
            const d = el("div");
            d.append(el("span", roleLabel(g.role)));
            const product = roles.find((r) => r.role === g.role)?.product;
            if (product) d.append(" ", badge(product));
            return d;
          },
        },
        { key: "staffScope", cell: (g) => scopeLabel(g) },
        { key: "staffGrantedCol", nowrap: true, cell: (g) => (g.createdAt ? fmtTime(g.createdAt) : t("staffBuiltIn")) },
        ...(canManage ? [{ key: "colActions", cell: (g: Grant) => button(t("staffRevoke"), () => void revoke(g), "danger small") }] : []),
      ],
      grants,
    ),
  );
}

async function load(): Promise<void> {
  try {
    const p = new URLSearchParams();
    const role = ($("#f-role") as HTMLSelectElement).value;
    const user = val("f-user");
    if (role) p.set("role", role);
    if (user) p.set("user", user);
    grants = (await api<{ staff: Grant[] }>("GET", `/admin/staff?${p}`)).staff;
    show(msg, "");
    renderList();
  } catch (e) {
    show(msg, errorText(e), "error");
  }
}

async function revoke(g: Grant): Promise<void> {
  const self = g.user.id === me.user.id;
  const text = t(self ? "staffRevokeSelfConfirm" : "staffRevokeConfirm", { user: who(g.user), role: roleLabel(g.role), scope: scopeLabel(g) });
  if (!(await ask(t("staffRevokeTitle"), text, t("staffRevoke")))) return;
  try {
    await api("DELETE", `/admin/staff/${encodeURIComponent(g.id)}`);
    await load();
    show(msg, t("staffRevoked"), "ok");
  } catch (e) {
    show(msg, errorText(e), "error");
  }
}

// ── grant ──

const roleSel = $<HTMLSelectElement>("#g-role");
const typeSel = $<HTMLSelectElement>("#g-scope-type");
let valueEl: HTMLSelectElement | HTMLInputElement = $<HTMLSelectElement>("#g-scope-value");
const userSel = $<HTMLSelectElement>("#g-user");

function roleOf(): RoleDef | undefined {
  return roles.find((r) => r.role === roleSel.value);
}
function drawGrantRole(): void {
  const r = roleOf();
  if (!r) return;
  $("#g-perms").textContent = t("staffPerms", { permissions: r.permissions.join(", ") }) + (r.product ? ` ${t("staffProductNote", { product: r.product })}` : "");
  const keep = typeSel.value;
  typeSel.replaceChildren();
  for (const s of r.scopes) {
    const o = el("option", t(s === "global" ? "scopeGlobal" : s === "region" ? "scopeRegion" : "scopeSchool"));
    o.value = s;
    typeSel.append(o);
  }
  if (r.scopes.includes(keep as ScopeType)) typeSel.value = keep;
  $("#g-scope-type-wrap").hidden = r.scopes.length === 1;
  drawScopeValue();
}
function drawScopeValue(): void {
  const type = typeSel.value as ScopeType;
  $("#g-scope-value-wrap").hidden = type === "global";
  if (type === "global") return;
  // Pickers come from the school master (the only list the API offers); without schools.read it is a typed code.
  let options: [string, string][] | undefined;
  if (schools) {
    options =
      type === "region"
        ? [...new Set(schools.map((s) => s.regionCode))].sort().map((c) => [c, c])
        : schools.map((s): [string, string] => [s.id, `${s.id}, ${s.name}`]);
  }
  const next = options ? el("select") : el("input");
  next.id = "g-scope-value";
  if (options && next instanceof HTMLSelectElement)
    for (const [v, label] of options) {
      const o = el("option", label);
      o.value = v;
      next.append(o);
    }
  valueEl.replaceWith(next);
  valueEl = next;
}

function openGrant(): void {
  show(gMsg, "");
  roleSel.replaceChildren();
  for (const r of roles) {
    if (r.role === "platform_admin") continue;
    const o = el("option", roleLabel(r.role));
    o.value = r.role;
    roleSel.append(o);
  }
  userSel.replaceChildren();
  $("#g-search").hidden = !canSearch;
  userSel.hidden = !canSearch;
  ($("#g-find") as HTMLInputElement).value = "";
  drawGrantRole();
  dlg.showModal();
}

$("#g-search").addEventListener("click", async () => {
  const q = val("g-find");
  userSel.replaceChildren();
  if (q.length < 2) return show(gMsg, t("usersTooShort"), "error");
  try {
    const { users } = await api<{ users: UserHit[] }>("GET", `/admin/users?q=${encodeURIComponent(q)}`);
    show(gMsg, users.length ? "" : t("listEmpty"), users.length ? "info" : "error");
    for (const u of users) {
      const o = el("option", who(u));
      o.value = u.id;
      userSel.append(o);
    }
    if (users.length) userSel.selectedIndex = 0;
  } catch (e) {
    show(gMsg, errorText(e), "error");
  }
});
roleSel.addEventListener("change", drawGrantRole);
typeSel.addEventListener("change", drawScopeValue);
$("#grant-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const userId = canSearch ? userSel.value : val("g-find");
  if (!userId) return show(gMsg, t("staffPickUser"), "error");
  const type = typeSel.value as ScopeType;
  const body: Record<string, string> = { userId, role: roleSel.value, scopeType: type };
  if (type !== "global") body.scopeValue = valueEl.value.trim();
  const ok = $<HTMLButtonElement>("#g-ok");
  ok.disabled = true;
  try {
    await api("POST", "/admin/staff", body);
    dlg.close();
    await load();
    show(msg, t("staffGrantedDone"), "ok");
  } catch (e) {
    show(gMsg, errorText(e), "error");
  } finally {
    ok.disabled = false;
  }
});
$("#g-cancel").addEventListener("click", () => dlg.close());

try {
  // Independent reads: together, not one after the other.
  const [rolesRes, schoolsRes] = await Promise.all([
    api<{ roles: RoleDef[] }>("GET", "/admin/staff/roles"),
    canManage && can(me, "schools.read") ? api<{ schools: School[] }>("GET", "/admin/schools") : undefined,
  ]);
  roles = rolesRes.roles;
  if (schoolsRes) schools = schoolsRes.schools;
} catch (e) {
  show(msg, errorText(e), "error");
}
if (canManage) {
  const open = $<HTMLButtonElement>("#grant-open");
  open.hidden = false;
  open.addEventListener("click", openGrant);
}
renderFilter();
$("#filters").addEventListener("submit", (ev) => {
  ev.preventDefault();
  void load();
});
onLangChange(() => {
  show(msg, "");
  renderFilter();
  renderList();
  if (dlg.open) drawGrantRole();
});
await load();
