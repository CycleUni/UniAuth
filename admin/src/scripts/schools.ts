import { lang, onLangChange, t } from "../i18n/runtime";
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
/** GET /admin/regions. `languages`: what school names are translated into there; the name itself is English. */
interface Place {
  code: string;
  name: string;
  translations: Record<string, Record<string, string>>;
}
interface Region extends Place {
  languages: string[];
  cities: Place[];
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
let regions: Region[] = [];

// One region at a time, as in UniBooks: its schools, its languages, its published list. The choice is kept for the next visit.
const REGION_KEY = "ua-admin-region";
let region = "";
try {
  region = localStorage.getItem(REGION_KEY) ?? "";
} catch {
  /* storage blocked: the first region */
}
const regionOf = (code: string): Region | undefined => regions.find((r) => r.code === code);
const placeName = (p: Place): string => p.translations[lang]?.name ?? p.name;
const LANG_KEY: Record<string, string> = { "zh-TW": "langZhTW", "zh-HK": "langZhHK", en: "langEn" };
const langLabel = (l: string): string => (LANG_KEY[l] ? t(LANG_KEY[l]!) : l);
/** The region's languages, then any other the school already has a name in (so it can be seen and removed). */
const nameLangs = (code: string, s?: School): string[] => [...new Set([...(regionOf(code)?.languages ?? []), ...Object.keys(s?.translations ?? {}).filter((l) => s!.translations[l]?.name)])];
// The whole list comes at once and is filtered here, as one types.
const list = listPage<School>({
  cols: () => [
    { key: "colName", title: (s) => s.name, subs: (s) => [s.id] },
    ...(regionOf(region)?.languages ?? []).map((l) => ({ key: LANG_KEY[l] ?? l, cell: (s: School) => s.translations[l]?.name ?? el("span", t("schoolNameMissing"), "muted") })),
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
    const [places, all] = await Promise.all([api<{ regions: Region[] }>("GET", "/admin/regions"), api<{ schools: School[] }>("GET", "/admin/schools")]);
    regions = places.regions;
    schools = all.schools;
    renderFilter();
    return { rows: filtered(), next: null };
  },
  count: (v) => t("schoolCount", { shown: v.rows?.length ?? 0, total: schools.filter((s) => s.regionCode === region).length }),
});

list.prepare();
renderFilter();
const me = await begin("schools.read");
const canWrite = can(me, "schools.write");
const canSso = can(me, "schools.sso");
const panel = drawer();
const bulk = drawer("bulk");
let openId: string | undefined; // undefined: closed; "" : adding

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
const option = (value: string, text: string) => {
  const o = el("option", text);
  o.value = value;
  return o;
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
  const state = ($("#f-state") as HTMLSelectElement).value;
  return schools.filter((s) => {
    if (s.regionCode !== region) return false;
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
  if (!regionOf(region)) region = regions[0]?.code ?? "";
  sel.replaceChildren(
    ...regions.map((r) => {
      const o = el("option", placeName(r));
      o.value = r.code;
      return o;
    }),
  );
  sel.value = region;
}

function chooseRegion(code: string): void {
  region = code;
  try {
    localStorage.setItem(REGION_KEY, code);
  } catch {
    /* storage blocked: this page only */
  }
  list.reshape(); // the name columns are the region's
  refilter();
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
  const home = regionOf(s.regionCode);
  const city = home?.cities.find((c) => c.code === s.cityCode);
  fact(facts, t("schoolRegion"), home ? placeName(home) : s.regionCode);
  fact(facts, t("schoolCity"), city ? placeName(city) : (s.cityCode ?? t("detailNone")));
  fact(facts, t("schoolShortCode"), s.code);
  for (const l of nameLangs(s.regionCode, s)) fact(facts, langLabel(l), s.translations[l]?.name ?? t("schoolNameMissing"));
  fact(facts, t("schoolMainDomain"), s.emailDomain);
  fact(facts, t("schoolDomains"), s.emailDomains.join(", ") || t("detailNone"));
  fact(
    facts,
    t("schoolStudentDomain"),
    s.studentEmailDomain || t("schoolStudentSame", { domain: s.emailDomain }),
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
  const code = s?.regionCode ?? region;
  const home = regionOf(code);
  const langs = nameLangs(code, s);
  const main = input("s-domain", s?.emailDomain, { required: true });
  const extra = area("s-domains", (s?.emailDomains ?? []).join("\n"));
  const student = el("select");
  student.id = "s-student";
  student.append(option("", ""));
  student.value = "";
  const google = el("fieldset");
  // Both choose among the school's domains, so they follow what the two fields above say.
  const picked = { student: s?.studentEmailDomain ?? "", google: new Set(s?.googleDomains) };
  const drawDomains = () => {
    const mine = main.value.trim().toLowerCase();
    // A stored choice outside the list (a subdomain) stays on offer.
    const all = [...new Set([mine, ...lines(extra.value.toLowerCase()), s?.studentEmailDomain ?? "", ...(s?.googleDomains ?? [])].filter(Boolean))];
    if (!all.includes(picked.student)) picked.student = "";
    student.replaceChildren(option("", t("schoolStudentSame", { domain: mine || t("schoolMainDomain") })), ...all.filter((d) => d !== mine).map((d) => option(d, d)));
    student.value = picked.student === mine ? "" : picked.student;
    google.replaceChildren(
      el("legend", t("schoolGoogleDomains")),
      ...all.map((d, i) => {
        const box = checkbox(`s-google-${i}`, d, picked.google.has(d));
        box.querySelector("input")!.addEventListener("change", (ev) => ((ev.target as HTMLInputElement).checked ? picked.google.add(d) : picked.google.delete(d)));
        return box;
      }),
      el("p", t("schoolGoogleHint"), "hint"),
    );
    google.hidden = !all.length;
    for (const d of picked.google) if (!all.includes(d)) picked.google.delete(d);
  };
  student.addEventListener("change", () => (picked.student = student.value));
  main.addEventListener("input", drawDomains);
  extra.addEventListener("input", drawDomains);
  drawDomains();
  const city = el("select");
  city.id = "s-city";
  city.append(option("", t("detailNone")), ...(home?.cities ?? []).map((c) => option(c.code, placeName(c))));
  city.value = s?.cityCode ?? "";
  // What cannot change is text, not a field.
  const fixed = el("dl", undefined, "facts");
  fact(fixed, t("schoolRegion"), home ? placeName(home) : code);
  if (s) {
    fact(fixed, t("schoolShortCode"), s.code);
    fact(fixed, t("schoolMainDomain"), s.emailDomain);
  }
  form.append(
    fixed,
    el("p", t(s ? "schoolFixed" : "schoolRegionNew"), "hint"),
    field(t("schoolNameMain"), input("s-name", s?.name, { required: true, maxLength: 200 }), t("schoolNameMainHint")),
    ...langs.map((l) => field(t("schoolNameIn", { lang: langLabel(l) }), input(`s-n-${l}`, s?.translations[l]?.name ?? "", { maxLength: 200 }))),
    ...(s ? [] : [field(t("schoolMainDomain"), main)]),
    field(t("schoolDomains"), extra, t("schoolOnePerLine")),
    field(t("schoolStudentDomain"), student),
    google,
    ...(s ? [] : [field(t("schoolShortCode"), input("s-code", "", { maxLength: 24 }), t("schoolCodeHint"))]),
    field(t("schoolCity"), city),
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
    for (const l of langs) {
      const { name: _, ...rest } = translations[l] ?? {};
      const name = v(`s-n-${l}`);
      if (name) translations[l] = { ...rest, name };
      else if (Object.keys(rest).length) translations[l] = rest;
      else delete translations[l];
    }
    const common = {
      name: v("s-name"),
      city: v("s-city") || null,
      translations,
      email_domains: lines(v("s-domains")),
      student_email_domain: picked.student,
      google_domains: [...picked.google],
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
                region: code,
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
  if (r.created.length) line(t("schoolWillCreate", { count: r.created.length, ids: r.created.join(", ") }), "msg ok");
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
  const group = (title: string, ...fields: HTMLElement[]) => {
    const set = el("fieldset", undefined, "stack");
    set.append(el("legend", title), ...fields);
    return set;
  };
  form.append(
    group(
      t("schoolSsoIdp"),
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
    ),
    group(
      t("schoolSsoClient"),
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
    ),
    group(
      t("schoolSsoPeople"),
      field(
        t("schoolSsoButton"),
        input("o-label", c?.buttonLabel ?? "", { maxLength: 40 }),
      ),
      field(
        t("schoolDomains"),
        area("o-domains", (c?.emailDomains ?? []).join("\n")),
        t("schoolOnePerLine"),
      ),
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
    ),
    checkbox("o-enabled", t("schoolSsoEnabled"), c?.enabled ?? false),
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
        try {
          await api("PUT", `/admin/schools/${encodeURIComponent(s.id)}/sso`, body);
        } catch (e) {
          // The API's general message would not say which of a dozen fields to change.
          const fields = e instanceof ApiError ? (e.body.fields as Record<string, string> | undefined) : undefined;
          if (fields?.emailDomains) return fail(t("schoolSsoDomainsForeign"));
          if (fields?.clientSecret) return fail(t("schoolSsoSecretAgain"));
          throw e;
        }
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
const bulkUrl = $<HTMLInputElement>("#bulk-url");
const bulkFetch = $<HTMLButtonElement>("#bulk-fetch");
let filledUrl = ""; // the address this page filled in: it follows the region, one typed by hand stays
let fetched = ""; // the text that came from an address
const listUrl = (code: string): string => `https://raw.githubusercontent.com/CycleUni/SchoolList/refs/heads/main/schools.${code}.json`;
let bulkItems: unknown[] = [];
/** What was previewed is no longer what the field says: nothing to apply until it is previewed again. */
function dropPreview(): void {
  bulkReport.replaceChildren();
  bulkApply.hidden = true;
  show(bulkMsg, "");
}
bulkJson.addEventListener("input", dropPreview);

function openImport(): void {
  if (!bulkUrl.value || bulkUrl.value === filledUrl) {
    const next = listUrl(region);
    if (next !== filledUrl && bulkJson.value === fetched) {
      bulkJson.value = fetched = ""; // the other region's list
      dropPreview();
    }
    bulkUrl.value = filledUrl = next;
  }
  bulk.open();
}

const fetchList = () => {
  const url = bulkUrl.value.trim();
  dropPreview();
  return act(
    bulkFetch,
    async () => {
      let items: unknown[];
      try {
        ({ items } = await api<{ items: unknown[] }>("GET", `/admin/schools/source?url=${encodeURIComponent(url)}`));
      } catch (e) {
        if (!(e instanceof ApiError) || (e.status !== 400 && e.status !== 503)) throw e;
        return show(bulkMsg, t(e.status === 400 ? "schoolImportUrlRefused" : "schoolImportFetchFailed"), "error");
      }
      bulkJson.value = fetched = JSON.stringify(items, null, 2);
      show(bulkMsg, t("schoolImportFetched", { count: items.length }), "ok");
    },
    (why) => show(bulkMsg, why, "error"),
    [bulkPreview, bulkApply],
  );
};
bulkFetch.addEventListener("click", () => void fetchList());
bulkUrl.addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter") return;
  ev.preventDefault(); // the form's own button previews
  if (!bulkFetch.disabled) void fetchList();
});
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
  // A bare array, or SchoolList's own `{ items: [...] }`. An item that names no region belongs to the one on screen.
  const found: unknown = Array.isArray(parsed) ? parsed : (parsed as { items?: unknown } | null)?.items;
  const items = (Array.isArray(found) ? found : []).map((x: unknown) => (x && typeof x === "object" && !("region" in x) ? { ...x, region } : x));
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
  imp.addEventListener("click", openImport);
}
for (const id of ["f-text", "f-state"]) $(`#${id}`).addEventListener("input", refilter);
$("#f-region").addEventListener("change", (ev) => chooseRegion((ev.target as HTMLSelectElement).value));
$("#filters").addEventListener("submit", (ev) => ev.preventDefault());
panel.dlg.addEventListener("close", () => {
  if (!panel.dlg.open) openId = undefined;
});
onLangChange(() => {
  renderFilter();
  renderDrawer();
});
await list.start("");
