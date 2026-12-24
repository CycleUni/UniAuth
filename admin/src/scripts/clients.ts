import { t } from "../i18n/runtime";
import { badge, breakable, drawer, el, fact } from "../lib/dom";
import { api } from "../lib/api";
import { listPage } from "../lib/listpage";
import { begin } from "../lib/shell";

// Shape: api/src/services/admin.ts (listClients). All of it is the Worker's configuration: this page shows it, and nothing here changes it.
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

const state = (c: Client) => (c.isActive ? badge(t("stateActive"), "ok") : badge(t("clientInactive"), "bad"));

const list = listPage<Client>({
  cols: () => [
    { key: "colName", title: (c) => c.name, subs: (c) => [c.id] },
    { key: "colState", w: "state", at: "corner", cell: state },
    { key: "clientRedirects", cell: (c) => String(c.redirectUris.length) },
    { key: "clientOrigins", cell: (c) => String(c.allowedOrigins.length) },
  ],
  key: (c) => c.id,
  open: (c) => openClient(c),
  load: async () => ({ rows: (await api<{ clients: Client[] }>("GET", "/admin/clients")).clients, next: null }),
});

list.prepare();
await begin("clients.read");
const panel = drawer();

function openClient(c: Client): void {
  panel.from(c.id);
  panel.title.textContent = c.name;
  const facts = el("dl", undefined, "facts");
  fact(facts, t("clientId"), c.id);
  fact(facts, t("colState"), state(c));
  fact(facts, t("clientConsent"), c.consentDocument);
  const listed = (label: string, entries: string[]) => {
    const rows = entries.map((v) => {
      const line = el("div");
      line.append(breakable(v));
      return line;
    });
    fact(facts, label, ...(rows.length ? rows : [t("detailNone")]));
  };
  listed(t("clientRedirects"), c.redirectUris);
  listed(t("clientOrigins"), c.allowedOrigins);
  listed(t("clientGoogle"), c.googleAudiences);
  listed(t("clientApple"), c.appleAudiences);
  panel.body.replaceChildren(el("p", t("clientReadOnly"), "muted"), facts);
  if (!panel.dlg.open) panel.open();
}

await list.start("");
