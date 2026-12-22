import { onLangChange, t } from "../i18n/runtime";
import { $, act, ask, badge, bar, button, drawer, el, fact, failNote, lines, say, show } from "../lib/dom";
import { ApiError, api, errorText } from "../lib/api";
import { listPage } from "../lib/listpage";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";

// Shapes: api/src/services/schools.ts (SchoolRecord, importItem, ImportReport), api/src/services/sso.ts (SsoConfig, ssoInput).
// Add is POST /admin/schools, edit is PUT /admin/schools/:id (region, short code and main domain are fixed); the bulk import stays for many at once.
interface School {
  id: string;
  regionCode: string;
  code: string;
  name: string;
  translations: Record<string, Record<string, string>>;
  emailDomain: string;
  emailDomains: string[];
  studentEmailDomain: string;
  googleDomains: string[];
  cityCode: string | null;
  isActive: boolean;
}
interface Report {
  applied: boolean;
  created: string[];
  modified: { id: string; changes: string[] }[];
  unchanged: string[];
  errors: { index: number; email_domain: string; error: string }[];
}
interface Sso {
  schoolId: string;
  enabled: boolean;
  buttonLabel: string | null;
  issuer: string | null;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string | null;
  jwksUri: string | null;
  clientId: string;
  hasSecret: boolean;
  scopes: string;
  claims: Record<string, string | undefined>;
  emailDomains: string[];
}

const state = (s: School) => (s.isActive ? badge(t("schoolOpen"), "ok") : badge(t("schoolClosed"), "bad"));
let schools: School[] = [];
// The whole list comes at once and is filtered here, as one types.
const list = listPage<School>({
  cols: () => [
    { key: "colName", title: (s) => s.name, subs: (s) => [s.id] },
    { key: "filterRegion", w: "code", cell: (s) => s.regionCode },
    {
      key: "schoolDomains",
      cell: (s) => {
        const d = el("div");
        for (const x of new Set([s.emailDomain, ...s.emailDomains])) d.append(el("span", x, "domain"), " ");
        return d;
      },
    },
    { key: "colState", w: "state", at: "corner", cell: state },
  ],
  key: (s) => s.id,
  open: (s) => open(s.id),
  async load() {
    schools = (await api<{ schools: School[] }>("GET", "/admin/schools")).schools;
    renderFilter();
    return { rows: filtered(), next: null };
  },
  count: (v) => t("schoolCount", { shown: v.rows?.length ?? 0, total: schools.length }),
});

list.prepare();
renderFilter();
const me = await begin("schools.read");
const canWrite = can(me, "schools.write");
const canSso = can(me, "schools.sso");
const panel = drawer();
const bulk = drawer("bulk");
let openId: string | undefined; // undefined: closed; "" : adding

const LANGS = ["zh-TW", "zh-HK", "en"] as const;
const input = (
  id: string,
  value = "",
  opts: Partial<HTMLInputElement> = {},
) => {
  const i = el("input");
  i.id = id;
  i.value = value;
  Object.assign(i, opts);
  return i;
};
function field(
  label: string,
  control: HTMLElement,
  hint?: string,
): HTMLElement {
  const f = el("div", undefined, "field");
  const l = el("label", label);
  l.htmlFor = control.id;
  f.append(l, control);
  if (hint) f.append(el("p", hint, "hint"));
  return f;
}
const area = (id: string, value: string, rows = 3) => {
  const a = el("textarea", undefined, "mono");
  a.id = id;
  a.rows = rows;
  a.value = value;
  a.spellcheck = false;
  return a;
};
const checkbox = (id: string, label: string, on: boolean) => {
  const w = el("label", undefined, "check");
  const c = el("input");
  c.type = "checkbox";
  c.id = id;
  c.checked = on;
  w.append(c, el("span", label));
  return w;
};

function filtered(): School[] {
  const text = ($("#f-text") as HTMLInputElement).value.trim().toLowerCase();
  const region = ($("#f-region") as HTMLSelectElement).value;
  const state = ($("#f-state") as HTMLSelectElement).value;
  return schools.filter((s) => {
    if (region && s.regionCode !== region) return false;
    if (state && String(+s.isActive) !== state) return false;
    if (!text) return true;
    const hay = [
      s.id,
      s.name,
      s.emailDomain,
      ...s.emailDomains,
      ...Object.values(s.translations).map((x) => x.name ?? ""),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(text);
  });
}

function renderFilter(): void {
  const sel = $<HTMLSelectElement>("#f-region");
  const keep = sel.value;
  sel.replaceChildren();
  const all = el("option", t("filterAll"));
  all.value = "";
  sel.append(all);
  for (const r of [...new Set(schools.map((s) => s.regionCode))].sort()) {
    const o = el("option", r);
    o.value = r;
    sel.append(o);
  }
  sel.value = keep;
}

const refilter = (): void => list.edit(() => ({ rows: filtered() }));

// ── drawer ──

function open(id: string): void {
  openId = id;
  panel.from(id || undefined);
  renderDrawer();
  if (!panel.dlg.open) panel.open();
}

function renderDrawer(): void {
  if (openId === undefined) return;
  const s = schools.find((x) => x.id === openId);
  const body = panel.body;
  body.replaceChildren();
  $("#drawer-title").textContent = s ? s.name : t("schoolAdd");
  if (!s) return void body.append(editForm(undefined));
  const facts = el("dl", undefined, "facts");
  fact(facts, "ID", el("code", s.id));
  fact(
    facts,
    t("filterRegion"),
    `${s.regionCode}${s.cityCode ? `, ${s.cityCode}` : ""}`,
  );
  fact(facts, t("schoolShortCode"), s.code);
  for (const l of LANGS)
    if (s.translations[l]?.name)
      fact(
        facts,
        t(`lang${l === "zh-TW" ? "ZhTW" : l === "zh-HK" ? "ZhHK" : "En"}`),
        s.translations[l]!.name!,
      );
  fact(facts, t("schoolMainDomain"), s.emailDomain);
  fact(facts, t("schoolDomains"), s.emailDomains.join(", ") || t("detailNone"));
  fact(
    facts,
    t("schoolStudentDomain"),
    s.studentEmailDomain || t("detailNone"),
  );
  fact(
    facts,
    t("schoolGoogleDomains"),
    s.googleDomains.join(", ") || t("detailNone"),
  );
  fact(
    facts,
    t("colState"),
    state(s),
  );
  body.append(facts);
  if (canWrite) {
    const a = el("div", undefined, "actions");
    a.append(
      button(
        t("schoolEdit"),
        () => {
          body.replaceChildren(editForm(s));
          $("#s-name").focus();
        },
        "secondary",
      ),
    );
    body.append(a);
  }
  if (canSso) {
    body.append(el("h3", t("schoolSso")));
    const holder = el("div");
    body.append(holder);
    void drawSso(s, holder);
  }
}

function editForm(s: School | undefined): HTMLElement {
  const form = el("form", undefined, "stack");
  const names = Object.fromEntries(
    LANGS.map((l) => [l, s?.translations[l]?.name ?? ""]),
  );
  form.append(
    field(
      t("colName"),
      input("s-name", s?.name, { required: true, maxLength: 200 }),
    ),
    field(
      t("schoolMainDomain"),
      input("s-domain", s?.emailDomain, { required: true, readOnly: !!s }),
    ),
    field(
      t("filterRegion"),
      input("s-region", s?.regionCode, {
        required: true,
        maxLength: 3,
        readOnly: !!s,
      }),
      s ? t("schoolRegionFixed") : undefined,
    ),
    field(
      t("schoolShortCode"),
      input("s-code", s?.code, { maxLength: 24, readOnly: !!s }),
      s ? undefined : t("schoolCodeHint"),
    ),
    field(
      t("schoolCity"),
      input("s-city", s?.cityCode ?? "", { maxLength: 8 }),
    ),
  );
  const names3 = el("fieldset");
  names3.append(el("legend", t("schoolNames")));
  for (const l of LANGS)
    names3.append(
      field(
        t(`lang${l === "zh-TW" ? "ZhTW" : l === "zh-HK" ? "ZhHK" : "En"}`),
        input(`s-n-${l}`, names[l], { maxLength: 200 }),
      ),
    );
  form.append(
    names3,
    field(
      t("schoolDomains"),
      area("s-domains", (s?.emailDomains ?? []).join("\n")),
      t("schoolOnePerLine"),
    ),
    field(
      t("schoolStudentDomain"),
      input("s-student", s?.studentEmailDomain ?? ""),
    ),
    field(
      t("schoolGoogleDomains"),
      area("s-google", (s?.googleDomains ?? []).join("\n")),
      t("schoolOnePerLine"),
    ),
    checkbox("s-active", t("schoolOpen"), s?.isActive ?? true),
  );
  const err = el("p", undefined, "msg");
  err.setAttribute("role", "alert");
  const actions = el("div", undefined, "actions dock");
  const save = el("button", t("save"));
  actions.append(
    save,
    button(
      t("cancel"),
      () => (s ? renderDrawer() : panel.close()),
      "secondary",
    ),
  );
  form.append(err, actions);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    show(err, "");
    const v = (id: string) =>
      ($(`#${id}`, form) as HTMLInputElement).value.trim();
    const translations: Record<string, Record<string, string>> = JSON.parse(
      JSON.stringify(s?.translations ?? {}),
    );
    for (const l of LANGS)
      if (v(`s-n-${l}`))
        translations[l] = { ...translations[l], name: v(`s-n-${l}`) };
    const common = {
      name: v("s-name"),
      city: v("s-city") || null,
      translations,
      email_domains: lines(v("s-domains")),
      student_email_domain: v("s-student"),
      google_domains: lines(v("s-google")),
      is_active: ($("#s-active", form) as HTMLInputElement).checked,
    };
    const mine = openId;
    // Closed, or another school opened meanwhile: the drawer is no longer this form's to draw.
    const here = () => form.isConnected && panel.dlg.open && openId === mine;
    await act(
      save,
      async () => {
        let school: School;
        try {
          ({ school } = s
            ? await api<{ school: School }>("PUT", `/admin/schools/${encodeURIComponent(s.id)}`, common)
            : await api<{ school: School }>("POST", "/admin/schools", {
                ...common,
                email_domain: v("s-domain"),
                region: v("s-region"),
                ...(v("s-code") ? { code: v("s-code") } : {}),
              }));
        } catch (e) {
          return here() ? show(err, saveError(e), "error") : say(saveError(e), "error");
        }
        schools = s ? schools.map((x) => (x.id === school.id ? school : x)) : [...schools, school];
        renderFilter();
        refilter();
        if (here()) open(school.id);
        say(t("schoolSaved"));
      },
    );
  });
  return form;
}

/** A 422 carries the planner's per-item errors (unknown region or city, a domain another school owns…). */
function saveError(e: unknown): string {
  if (e instanceof ApiError && e.status === 422) {
    const errors =
      (e.body as unknown as { errors?: Report["errors"] }).errors ?? [];
    if (errors.length) return errors.map((x) => x.error).join("; ");
  }
  return errorText(e);
}

async function post(
  items: unknown[],
  action: "preview" | "apply",
): Promise<Report> {
  try {
    return await api<Report>("POST", "/admin/schools/import", {
      action,
      items,
    });
  } catch (e) {
    // 422 carries the report with its per-item errors
    if (e instanceof ApiError && e.status === 422)
      return {
        applied: false,
        created: [],
        modified: [],
        unchanged: [],
        errors:
          (e.body as unknown as { errors?: Report["errors"] }).errors ?? [],
      };
    throw e;
  }
}

function reportView(r: Report): HTMLElement {
  const box = el("div", undefined, "stack");
  const line = (text: string, cls?: string) => box.append(el("p", text, cls));
  if (r.errors.length)
    for (const e of r.errors)
      line(`${e.email_domain} (#${e.index + 1}): ${e.error}`, "msg error");
  for (const id of r.created) line(t("schoolWillCreate", { id }), "msg ok");
  for (const m of r.modified)
    line(
      t("schoolWillChange", { id: m.id, changes: m.changes.join(", ") }),
      "msg ok",
    );
  if (r.unchanged.length)
    line(t("schoolUnchanged", { count: r.unchanged.length }), "muted");
  if (!r.errors.length && !r.created.length && !r.modified.length)
    line(t("nothingChanged"), "muted");
  if (r.applied) line(t("schoolApplied"), "msg ok");
  return box;
}

// ── campus SSO ──

async function drawSso(s: School, holder: HTMLElement): Promise<void> {
  holder.replaceChildren(bar());
  let cfg: Sso | null = null;
  try {
    cfg = (
      await api<{ sso: Sso }>(
        "GET",
        `/admin/schools/${encodeURIComponent(s.id)}/sso`,
      )
    ).sso;
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404))
      return void holder.replaceChildren(failNote(e, () => drawSso(s, holder)));
  }
  if (openId !== s.id) return;
  holder.replaceChildren(el("p", cfg ? t("schoolSsoOn", { client: cfg.clientId }) : t("schoolSsoNone"), "muted"));
  if (!canWrite) return;
  const form = el("form", undefined, "stack");
  const c = cfg;
  form.append(
    checkbox("o-enabled", t("schoolSsoEnabled"), c?.enabled ?? false),
    field(
      t("schoolSsoButton"),
      input("o-label", c?.buttonLabel ?? "", { maxLength: 40 }),
    ),
    field("Issuer", input("o-issuer", c?.issuer ?? "")),
    field(
      t("schoolSsoAuth"),
      input("o-auth", c?.authorizationEndpoint ?? "", { required: true }),
    ),
    field(
      t("schoolSsoToken"),
      input("o-token", c?.tokenEndpoint ?? "", { required: true }),
    ),
    field("Userinfo", input("o-userinfo", c?.userinfoEndpoint ?? "")),
    field("JWKS", input("o-jwks", c?.jwksUri ?? "")),
    field(
      "Client ID",
      input("o-client", c?.clientId ?? "", { required: true }),
    ),
    field(
      t("schoolSsoSecret"),
      input("o-secret", "", { type: "password", autocomplete: "new-password" }),
      c?.hasSecret ? t("schoolSsoSecretSet") : t("schoolSsoSecretNone"),
    ),
    field("Scopes", input("o-scopes", c?.scopes ?? "openid email profile")),
    field(
      t("schoolSsoClaims"),
      area(
        "o-claims",
        JSON.stringify(
          c?.claims ?? { subject: "sub", email: "email", name: "name" },
          null,
          1,
        ),
        5,
      ),
      t("schoolSsoClaimsHint"),
    ),
    field(
      t("schoolDomains"),
      area("o-domains", (c?.emailDomains ?? []).join("\n")),
      t("schoolOnePerLine"),
    ),
  );
  const err = el("p", undefined, "msg");
  err.setAttribute("role", "alert");
  const actions = el("div", undefined, "actions");
  const save = el("button", t("save"));
  const fail = (text: string) => (form.isConnected ? show(err, text, "error") : say(text, "error"));
  actions.append(save);
  if (c) {
    const remove = button(
      t("schoolSsoRemove"),
      async () => {
        if (!(await ask(t("schoolSsoRemove"), t("schoolSsoRemoveConfirm"), t("remove")))) return;
        await act(
          remove,
          async () => {
            await api("DELETE", `/admin/schools/${encodeURIComponent(s.id)}/sso`);
            say(t("saved"));
            if (form.isConnected) await drawSso(s, holder);
          },
          fail,
          [save],
        );
      },
      "danger",
    );
    actions.append(remove);
  }
  form.append(err, actions);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const v = (id: string) =>
      ($(`#${id}`, form) as HTMLInputElement).value.trim();
    let claims: unknown;
    try {
      claims = JSON.parse(v("o-claims"));
    } catch {
      return void show(err, t("schoolSsoClaimsInvalid"), "error");
    }
    const body = {
      enabled: ($("#o-enabled", form) as HTMLInputElement).checked,
      buttonLabel: v("o-label") || null,
      issuer: v("o-issuer") || null,
      authorizationEndpoint: v("o-auth"),
      tokenEndpoint: v("o-token"),
      userinfoEndpoint: v("o-userinfo") || null,
      jwksUri: v("o-jwks") || null,
      clientId: v("o-client"),
      // write-only: an empty field keeps the stored secret
      ...(v("o-secret") ? { clientSecret: v("o-secret") } : {}),
      scopes: v("o-scopes"),
      claims,
      emailDomains: lines(v("o-domains")),
    };
    show(err, "");
    await act(
      save,
      async () => {
        await api("PUT", `/admin/schools/${encodeURIComponent(s.id)}/sso`, body);
        say(t("saved"));
        if (form.isConnected) await drawSso(s, holder);
      },
      fail,
      [...actions.querySelectorAll("button")].filter((b) => b !== save),
    );
  });
  // Folded: a dozen fields most visits do not come for
  const fold = el("details", undefined, "fold");
  fold.append(el("summary", t(c ? "ssoEdit" : "ssoAdd")), form);
  holder.append(fold);
}

// ── bulk import ──

const bulkMsg = $("#bulk-msg");
const bulkReport = $("#bulk-report");
const bulkApply = $<HTMLButtonElement>("#bulk-apply");
const bulkPreview = $<HTMLButtonElement>("#bulk-preview");
const bulkJson = $<HTMLTextAreaElement>("#bulk-json");
let bulkItems: unknown[] = [];
/** What was previewed is no longer what the field says: nothing to apply until it is previewed again. */
function dropPreview(): void {
  bulkReport.replaceChildren();
  bulkApply.hidden = true;
  show(bulkMsg, "");
}
bulkJson.addEventListener("input", dropPreview);
$("#bulk-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (bulkPreview.disabled) return;
  dropPreview();
  const text = bulkJson.value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return show(bulkMsg, t("schoolImportInvalid"), "error");
  }
  const items = Array.isArray(parsed) ? parsed : [];
  if (!items.length) return show(bulkMsg, t("schoolImportEmpty"), "error");
  void act(
    bulkPreview,
    async () => {
      const r = await post(items, "preview");
      if (bulkJson.value !== text) return; // edited meanwhile: this is not its preview
      bulkItems = items;
      bulkReport.replaceChildren(reportView(r));
      bulkApply.hidden = !!r.errors.length || (!r.created.length && !r.modified.length);
    },
    (why) => show(bulkMsg, why, "error"),
  );
});
bulkApply.addEventListener("click", () =>
  act(
    bulkApply,
    async () => {
      const r = await post(bulkItems, "apply");
      bulkReport.replaceChildren(reportView(r));
      bulkApply.hidden = true;
      if (r.applied) void list.reload();
    },
    (why) => show(bulkMsg, why, "error"),
    [bulkPreview],
  ),
);

if (canWrite) {
  const add = $<HTMLButtonElement>("#add");
  add.hidden = false;
  add.addEventListener("click", () => open(""));
  const imp = $<HTMLButtonElement>("#import");
  imp.hidden = false;
  imp.addEventListener("click", () => bulk.open());
}
for (const id of ["f-text", "f-region", "f-state"]) $(`#${id}`).addEventListener("input", refilter);
$("#filters").addEventListener("submit", (ev) => ev.preventDefault());
panel.dlg.addEventListener("close", () => {
  if (!panel.dlg.open) openId = undefined;
});
onLangChange(() => {
  renderFilter();
  renderDrawer();
});
await list.start("");
