import { onLangChange, t } from "../i18n/runtime";
import { $, ask, badge, drawer, el, emptyNote, lines, show, table } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";

// Shape: api/src/services/admin.ts (toClient). Not in the API: creating or deleting a client.
interface Client {
  id: string;
  name: string;
  redirectUris: string[];
  allowedOrigins: string[];
  googleAudiences: string[];
  appleAudiences: string[];
  consentDocument: string;
  isActive: boolean;
}

const me = await begin("clients.read");
const canWrite = can(me, "clients.write");
// Origins and audiences are trust anchors (WebAuthn related origins, which ID tokens count): the server lets only a platform administrator change them.
const isPlatform = me.roles.some((r) => r.role === "platform_admin");
const msg = $("#msg");
const panel = drawer();
let clients: Client[] = [];
let openId: string | undefined;

const FIELDS = [
  ["redirectUris", "clientRedirects", "clientRedirectsHelp"],
  ["allowedOrigins", "clientOrigins", "clientOriginsHelp"],
  ["googleAudiences", "clientGoogle", "clientAudiencesHelp"],
  ["appleAudiences", "clientApple", "clientAudiencesHelp"],
] as const;
// Every field but the redirect URIs.
const PLATFORM_ONLY = new Set<string>(FIELDS.slice(1).map((f) => f[0]));

function renderList(): void {
  const box = $("#items");
  box.replaceChildren();
  if (!clients.length) return void box.append(emptyNote());
  box.append(
    table<Client>(
      [
        { key: "colName", cell: (c) => el("strong", c.name) },
        { key: "colId", cell: (c) => el("code", c.id) },
        { key: "colState", nowrap: true, cell: (c) => (c.isActive ? badge(t("stateActive"), "ok") : badge(t("clientInactive"), "bad")) },
        { key: "clientRedirects", cell: (c) => String(c.redirectUris.length) },
        { key: "clientOrigins", cell: (c) => String(c.allowedOrigins.length) },
      ],
      clients,
      (c) => openClient(c.id),
    ),
  );
}

function openClient(id: string): void {
  openId = id;
  renderDrawer();
  if (!panel.dlg.open) panel.open();
}

function renderDrawer(): void {
  const c = clients.find((x) => x.id === openId);
  if (!c) return;
  const body = panel.body;
  body.replaceChildren();
  const form = el("form", undefined, "stack");
  form.append(el("p", `${c.name} (${c.id}), ${t("clientConsent", { document: c.consentDocument })}`, "muted"));
  const area = (name: (typeof FIELDS)[number]) => {
    const field = el("div", undefined, "field");
    const id = `c-${name[0]}`;
    const label = el("label", t(name[1]));
    label.htmlFor = id;
    const ta = el("textarea", undefined, "mono");
    ta.id = id;
    ta.rows = 4;
    ta.spellcheck = false;
    ta.readOnly = !canWrite || (PLATFORM_ONLY.has(name[0]) && !isPlatform);
    ta.value = c[name[0]].join("\n");
    field.append(label, ta, el("p", t(name[2]), "hint"));
    return field;
  };
  for (const f of FIELDS) form.append(area(f));
  const active = el("label", undefined, "check");
  const box = el("input");
  box.type = "checkbox";
  box.id = "c-active";
  box.checked = c.isActive;
  box.disabled = !canWrite;
  active.append(box, el("span", t("clientActiveLabel")));
  form.append(active);
  const err = el("p", undefined, "msg");
  err.id = "c-msg";
  err.setAttribute("role", "alert");
  form.append(err);
  if (canWrite) {
    form.append(el("p", t("clientDanger"), "notice warn"));
    const actions = el("div", undefined, "actions");
    actions.append(el("button", t("save")));
    form.append(actions);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void save(c, form, err);
    });
  }
  body.append(form);
}

async function save(c: Client, form: HTMLElement, err: HTMLElement): Promise<void> {
  const patch: Record<string, unknown> = {};
  const removedRedirects: string[] = [];
  for (const [name] of FIELDS) {
    const next = lines(($(`#c-${name}`, form) as HTMLTextAreaElement).value);
    if (JSON.stringify(next) !== JSON.stringify(c[name])) patch[name] = next;
    if (name === "redirectUris") removedRedirects.push(...c.redirectUris.filter((u) => !next.includes(u)));
  }
  const active = ($("#c-active", form) as HTMLInputElement).checked;
  if (active !== c.isActive) patch.isActive = active;
  if (!Object.keys(patch).length) return show(err, t("nothingChanged"), "info");
  // The dangerous changes ask first: turning a product off signs everyone out of it, a removed redirect breaks its sign-in.
  if (patch.isActive === false && !(await ask(t("clientOffTitle", { name: c.name }), t("clientConfirmOff", { name: c.name }), t("clientOff")))) return;
  if (removedRedirects.length && !(await ask(t("clientRedirectsTitle"), t("clientConfirmRedirects", { count: removedRedirects.length, name: c.name }), t("save")))) return;
  try {
    const { client } = await api<{ client: Client }>("PATCH", `/admin/clients/${encodeURIComponent(c.id)}`, patch);
    clients = clients.map((x) => (x.id === client.id ? client : x));
    renderList();
    renderDrawer();
    show(msg, t("saved"), "ok");
  } catch (e) {
    show(err, errorText(e), "error");
  }
}

try {
  clients = (await api<{ clients: Client[] }>("GET", "/admin/clients")).clients;
} catch (e) {
  show(msg, errorText(e), "error");
}
renderList();
onLangChange(() => {
  show(msg, "");
  renderList();
  renderDrawer();
});
