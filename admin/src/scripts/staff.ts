import { onLangChange, t } from "../i18n/runtime";
import { $, act, ask, button, el, say, show, stamp, val, who, type Column } from "../lib/dom";
import { api } from "../lib/api";
import { listPage, onFilter } from "../lib/listpage";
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
  products: string[];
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

let canManage = true; // the shape of the table until the permissions are known
const dlg = $<HTMLDialogElement>("#grant");
const gMsg = $("#grant-msg");
let roles: RoleDef[] | undefined;
let schools: School[] | undefined;

const roleLabel = (r: string) => t(`role_${r}`);
const scopeLabel = (g: { scopeType: ScopeType; scopeValue: string }) => (g.scopeType === "global" ? t("scopeGlobal") : `${t(g.scopeType === "region" ? "scopeRegion" : "scopeSchool")}: ${g.scopeValue}`);

const list = listPage<Grant>({
  cols: () => {
    const cols: Column<Grant>[] = [
      { key: "colUser", title: (g) => g.user.displayName || g.user.email, subs: (g) => [g.user.email] },
      {
        key: "staffRole",
        cell: (g) => {
          const d = el("div", roleLabel(g.role));
          const products = roles?.find((r) => r.role === g.role)?.products ?? [];
          if (products.length) d.append(el("span", products.join(", "), "sub"));
          return d;
        },
      },
      { key: "staffScope", cell: (g) => scopeLabel(g) },
      { key: "staffGrantedCol", w: "date", cell: (g) => (g.createdAt ? stamp(g.createdAt) : t("staffBuiltIn")) },
    ];
    if (canManage)
      cols.push({
        key: "colActions",
        w: "act",
        at: "foot",
        cell: (g) => {
          const b = button(t("staffRevoke"), () => revoke(g, b), "danger small");
          return b;
        },
      });
    return cols;
  },
  key: (g) => g.id,
  async load(query) {
    // The roles come with the first list (and again after a failure): their names fill the filter and the grant dialog.
    const [staff] = await Promise.all([api<{ staff: Grant[] }>("GET", `/admin/staff?${query}`), roles ? undefined : loadCatalogue()]);
    return { rows: staff.staff, next: null };
  },
});

list.prepare();
renderFilter();
const me = await begin("staff.read");
canManage = can(me, "staff.manage");
const canSearch = can(me, "users.read");
const grantButton = $<HTMLButtonElement>("#grant-open");
grantButton.hidden = !canManage;
grantButton.disabled = true; // until the roles to choose from are there

async function loadCatalogue(): Promise<void> {
  // Independent reads: together, not one after the other.
  const [rolesRes, schoolsRes] = await Promise.all([
    api<{ roles: RoleDef[] }>("GET", "/admin/staff/roles"),
    canManage && can(me, "schools.read") ? api<{ schools: School[] }>("GET", "/admin/schools") : undefined,
  ]);
  roles = rolesRes.roles;
  schools = schoolsRes?.schools;
  renderFilter();
  grantButton.disabled = false;
}

function renderFilter(): void {
  const sel = $<HTMLSelectElement>("#f-role");
  const keep = sel.value;
  sel.replaceChildren(new Option(t("filterAll"), ""), ...(roles ?? []).map((r) => new Option(roleLabel(r.role), r.role)));
  sel.value = keep;
}

function search(): Promise<void> {
  const p = new URLSearchParams();
  if (val("f-role")) p.set("role", val("f-role"));
  if (val("f-user")) p.set("user", val("f-user"));
  return list.start(p.toString());
}

async function revoke(g: Grant, pressed: HTMLButtonElement): Promise<void> {
  const self = g.user.id === me.user.id;
  const text = t(self ? "staffRevokeSelfConfirm" : "staffRevokeConfirm", { user: who(g.user), role: roleLabel(g.role), scope: scopeLabel(g) });
  if (!(await ask(t("staffRevokeTitle"), text, t("staffRevoke")))) return;
  await act(pressed, async () => {
    await api("DELETE", `/admin/staff/${encodeURIComponent(g.id)}`);
    list.edit((rows) => ({ rows: rows.filter((x) => x.id !== g.id) }));
    say(t("staffRevoked"));
  });
}

// ── grant ──

const roleSel = $<HTMLSelectElement>("#g-role");
const typeSel = $<HTMLSelectElement>("#g-scope-type");
let valueEl: HTMLSelectElement | HTMLInputElement = $<HTMLSelectElement>("#g-scope-value");
const userSel = $<HTMLSelectElement>("#g-user");

function roleOf(): RoleDef | undefined {
  return roles?.find((r) => r.role === roleSel.value);
}
function drawGrantRole(): void {
  const r = roleOf();
  if (!r) return;
  $("#g-perms").textContent = t("staffPerms", { permissions: r.permissions.join(", ") }) + (r.products.length ? ` ${t("staffProductNote", { product: r.products.join(", ") })}` : "");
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
  for (const r of roles ?? []) {
    if (r.role === "platform_admin") continue;
    const o = el("option", roleLabel(r.role));
    o.value = r.role;
    roleSel.append(o);
  }
  findTurn++;
  userSel.replaceChildren();
  $("#g-search").hidden = !canSearch;
  userSel.hidden = true; // until there is somebody in it
  ($("#g-find") as HTMLInputElement).value = "";
  drawGrantRole();
  dlg.showModal();
}

const findField = $<HTMLInputElement>("#g-find");
const findButton = $<HTMLButtonElement>("#g-search");
let findTurn = 0; // the search whose answer is wanted
async function find(): Promise<void> {
  const q = findField.value.trim();
  if (q.length < 2) return show(gMsg, t("usersTooShort"), "error");
  const mine = ++findTurn;
  await act(
    findButton,
    async () => {
      const { users } = await api<{ users: UserHit[] }>("GET", `/admin/users?q=${encodeURIComponent(q)}`);
      if (mine !== findTurn) return;
      show(gMsg, users.length ? "" : t("listEmpty"));
      userSel.replaceChildren(...users.map((u) => new Option(who(u), u.id)));
      userSel.hidden = !users.length;
      if (users.length) userSel.selectedIndex = 0;
    },
    (text) => {
      if (mine === findTurn) show(gMsg, text, "error");
    },
  );
}
findButton.addEventListener("click", () => void find());
findField.addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" || ev.isComposing || !canSearch) return;
  ev.preventDefault(); // looks for the person; it must not grant the role
  void find();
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
  show(gMsg, "");
  await act(
    $<HTMLButtonElement>("#g-ok"),
    async () => {
      await api("POST", "/admin/staff", body);
      dlg.close();
      say(t("staffGrantedDone"));
      void list.reload();
    },
    (text) => show(gMsg, text, "error"),
  );
});
$("#g-cancel").addEventListener("click", () => dlg.close());

grantButton.addEventListener("click", openGrant);
onFilter(search);
onLangChange(() => renderFilter());
await search();
