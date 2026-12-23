import { joinClauses } from "@web/i18n/format";
import { lang, t } from "../i18n/runtime";
import { $, act, ask, badge, breakable, drawer, el, fact, lines, say, show } from "../lib/dom";
import { api } from "../lib/api";
import { listPage } from "../lib/listpage";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";

// Shape: api/src/services/admin.ts (toClient). Not in the API: creating or deleting a client.
interface Client {
  id: string;
  name: string;
  redirectUris: string[];
  /** Read-only: CLIENT_ORIGINS in the Worker's configuration. */
  allowedOrigins: string[];
  googleAudiences: string[];
  appleAudiences: string[];
  consentDocument: string;
  isActive: boolean;
}

const list = listPage<Client>({
  cols: () => [
    { key: "colName", title: (c) => c.name, subs: (c) => [c.id] },
    { key: "colState", w: "state", at: "corner", cell: (c) => (c.isActive ? badge(t("stateActive"), "ok") : badge(t("clientInactive"), "bad")) },
    { key: "clientRedirects", cell: (c) => String(c.redirectUris.length) },
    { key: "clientOrigins", cell: (c) => String(c.allowedOrigins.length) },
  ],
  key: (c) => c.id,
  open: (c) => openClient(c),
  load: async () => ({ rows: (await api<{ clients: Client[] }>("GET", "/admin/clients")).clients, next: null }),
});

list.prepare();
const me = await begin("clients.read");
const canWrite = can(me, "clients.write");
// Audiences are trust anchors (which ID tokens count): the server lets only a platform administrator change them.
const isPlatform = me.roles.some((r) => r.role === "platform_admin");
const panel = drawer();
let openId: string | undefined;

const FIELDS = [
  ["redirectUris", "clientRedirects", "clientRedirectsHelp"],
  ["googleAudiences", "clientGoogle", "clientAudiencesHelp"],
  ["appleAudiences", "clientApple", "clientAudiencesHelp"],
] as const;
// Every field but the redirect URIs.
const PLATFORM_ONLY = new Set<string>(FIELDS.slice(1).map((f) => f[0]));

function openClient(c: Client): void {
  openId = c.id;
  panel.from(c.id);
  renderDrawer(c);
  if (!panel.dlg.open) panel.open();
}

function renderDrawer(c: Client): void {
  panel.title.textContent = c.name;
  const body = panel.body;
  body.replaceChildren();
  const form = el("form", undefined, "stack");
  form.append(el("p", joinClauses(lang, [c.id, t("clientConsent", { document: c.consentDocument })]), "muted"));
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
  // Set at deploy time, so plain text and not a field: nothing here can change it.
  const row = (child: Node) => {
    const div = el("div");
    div.append(child);
    return div;
  };
  const facts = el("dl", undefined, "facts");
  const origins = c.allowedOrigins.length ? c.allowedOrigins.map(breakable) : [el("span", t("sanctionNoNote"))];
  fact(facts, t("clientOrigins"), ...origins.map(row), row(el("span", t("clientOriginsHelp"), "muted")));
  form.append(facts);
  const active = el("label", undefined, "check");
  const box = el("input");
  box.type = "checkbox";
  box.id = "c-active";
  box.checked = c.isActive;
  box.disabled = !canWrite;
  active.append(box, el("span", t("clientActiveLabel")));
  form.append(active);
  if (canWrite) {
    const err = el("p", undefined, "msg");
    err.setAttribute("role", "alert");
    const actions = el("div", undefined, "actions dock");
    const button = el("button", t("save"));
    actions.append(button);
    form.append(el("p", t("clientDanger"), "notice warn"), err, actions);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void save(c, form, err, button);
    });
  }
  body.append(form);
}

async function save(c: Client, form: HTMLElement, err: HTMLElement, button: HTMLButtonElement): Promise<void> {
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
  show(err, "");
  await act(
    button,
    async () => {
      const { client } = await api<{ client: Client }>("PATCH", `/admin/clients/${encodeURIComponent(c.id)}`, patch);
      list.edit((rows) => ({ rows: rows.map((x) => (x.id === client.id ? client : x)) }));
      if (openId === client.id) renderDrawer(client); // unless another one was opened meanwhile
      say(t("saved"));
    },
    (text) => (form.isConnected ? show(err, text, "error") : say(text, "error")),
  );
}

panel.dlg.addEventListener("close", () => {
  if (!panel.dlg.open) openId = undefined;
});
await list.start("");
