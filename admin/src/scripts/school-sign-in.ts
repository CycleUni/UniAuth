import { errorTextOf, fmtTime, onLangChange, t } from "../i18n/runtime";
import { $, act, ask, el, failNote, say, show, table, type Column } from "../lib/dom";
import { ApiError, api, errorText } from "../lib/api";
import { begin, viewSchool } from "../lib/shell";
import { allSchools, type SchoolInfo } from "../lib/schoolinfo";
import { CLAIMS, ENDPOINTS, PASSWORD_FIELDS, defaultClaims, bodyOf, differences, fieldError, offersOwn, ssoCalls, valuesOf, type Difference, type PasswordValues, type SsoView, type Values, type Way } from "../lib/sso-form";
import { PRESETS, presetById, presetForPassword, presetIssuer, presetOf } from "../lib/sso-presets";
import { testNodes, type TestResult } from "../lib/sso-test";

// A test sign-in comes back as ?test=; its result can be read once, so the address loses it at once and the page keeps the answer.
const address = new URL(location.href);
const testId = address.searchParams.get("test");
if (testId !== null) {
  address.searchParams.delete("test");
  history.replaceState(null, "", address);
}

await begin("school-sign-in");
const school = viewSchool()!;
const calls = ssoCalls(school);

const form = $<HTMLFormElement>("#sso");
const msg = $("#sso-msg");
const draftMsg = $("#draft-msg");
const status = $("#list-status");
const save = $<HTMLButtonElement>("#save");
const testButton = $<HTMLButtonElement>("#test");
const remove = $<HTMLButtonElement>("#remove");
const approve = $<HTMLButtonElement>("#approve");
const discard = $<HTMLButtonElement>("#discard");
const discoverButton = $<HTMLButtonElement>("#o-discover");
const provider = $<HTMLSelectElement>("#o-provider");
const input = (id: string) => $<HTMLInputElement>(`#o-${id}`);
const endpoints = $<HTMLDetailsElement>("#o-endpoints");
const way = $<HTMLSelectElement>("#o-way");

let view: SsoView;
let record: SchoolInfo | undefined;
let result: TestResult | undefined;
let resultError: unknown;
/** The issuer the endpoints in the form belong to. */
let discovered = "";
/** The form as it was filled, to tell whether there is something unsaved. */
let clean = "";

// ── the form ──

function values(): Values {
  const preset = presetById(provider.value);
  return {
    way: way.value as Way,
    pw: Object.fromEntries(PASSWORD_FIELDS.map((f) => [f.id, input(f.id).value])) as PasswordValues,
    issuer: presetIssuer(preset, input("tenant").value) ?? input("issuer").value,
    authorizationEndpoint: input("authorizationEndpoint").value,
    tokenEndpoint: input("tokenEndpoint").value,
    userinfoEndpoint: input("userinfoEndpoint").value,
    jwksUri: input("jwksUri").value,
    clientId: input("clientId").value,
    scopes: input("scopes").value,
    claims: Object.fromEntries(CLAIMS.map((c) => [c.id, $<HTMLInputElement>(`#o-claim-${c.id}`).value])),
    emailDomains: [...form.querySelectorAll<HTMLInputElement>("#o-emailDomains input:checked")].map((c) => c.value),
    enabled: input("enabled").checked,
    buttonLabel: input("buttonLabel").value,
    clientSecret: input("clientSecret").value,
  };
}
const snapshot = () => JSON.stringify(bodyOf(values(), offersOwn(view)));

/** Only the fields of the chosen way, and within it those its own choices ask for. */
function drawWay(): void {
  const chosen = way.value as Way;
  for (const node of form.querySelectorAll<HTMLElement>("[data-ways]")) node.hidden = !node.dataset.ways!.split(" ").includes(chosen);
  $("#o-headerName-wrap").hidden = input("auth").value !== "header";
  const service = input("bind").value === "service";
  $("#o-pattern-wrap").hidden = service;
  $("#o-bindDn-wrap").hidden = !service;
  // A pattern that is a DN already names the entry: nothing is searched for (api/src/lib/school-password-settings.ts isDnPattern).
  for (const node of form.querySelectorAll<HTMLElement>("[data-search]")) node.hidden = !service && (!input("pattern").value || input("pattern").value.includes("="));
  $("#o-clientSecret-wrap").hidden = (chosen === "http" && input("auth").value === "none") || (chosen === "ldap" && !service);
  for (const p of PRESETS) {
    const option = provider.querySelector<HTMLOptionElement>(`option[value="${p.id}"]`)!;
    option.hidden = option.disabled = chosen === "oauth" && !!p.pageOnly;
  }
  if (chosen === "oauth" && presetForPassword(provider.value) !== provider.value) {
    provider.value = presetForPassword(provider.value);
    changeProvider();
  }
  const name = $("#o-secret-name");
  name.dataset.t = chosen === "http" ? "ssoServerSecret" : chosen === "ldap" ? "ssoBindPassword" : "schoolSsoSecret";
  name.textContent = t(name.dataset.t);
}

/** A test of a password way takes an account: offered when the saved settings (the draft, else the live ones) are one. */
const testsPassword = (): boolean => (view.draft ?? view.sso)?.way === "password";

/** Which fields the chosen provider asks for. Custom shows everything; the others keep the endpoints folded. */
function drawProvider(): void {
  const preset = presetById(provider.value);
  $("#o-tenant-wrap").hidden = !preset.issuer?.includes("{tenant}");
  $("#o-issuer-wrap").hidden = !!preset.issuer;
  $("#o-discover-wrap").hidden = preset.issuer === null;
  endpoints.open = preset.issuer === null;
}

function fill(): void {
  const v = valuesOf(view);
  const hasEndpoints = !!v.tokenEndpoint;
  const chosen = presetOf(v.issuer || null, hasEndpoints);
  provider.value = chosen.id;
  input("tenant").value = chosen.tenant;
  input("issuer").value = v.issuer;
  way.value = v.way;
  for (const f of PASSWORD_FIELDS) input(f.id).value = v.pw[f.id];
  drawProvider();
  drawWay();
  // After the two above, which empty the endpoints of a provider they turn away from.
  for (const e of ENDPOINTS) input(e.id).value = v[e.id];
  input("scopes").value = v.scopes;
  input("clientId").value = v.clientId;
  input("clientSecret").value = "";
  $("#o-saved").hidden = !(view.draft ?? view.sso)?.hasSecret;
  for (const c of CLAIMS) $<HTMLInputElement>(`#o-claim-${c.id}`).value = v.claims[c.id] ?? "";
  const own = [record?.emailDomain ?? "", ...(record?.emailDomains ?? []), ...v.emailDomains].filter(Boolean);
  const box = $("#o-emailDomains");
  box.replaceChildren(box.querySelector("legend")!);
  for (const d of new Set(own)) {
    const label = el("label", undefined, "check");
    const c = el("input");
    c.type = "checkbox";
    c.value = d;
    c.checked = v.emailDomains.includes(d);
    label.append(c, el("span", d));
    box.append(label);
  }
  const offered = offersOwn(view);
  $("#o-buttonLabel-wrap").hidden = !offered;
  $("#o-enabled-wrap").hidden = !offered;
  input("buttonLabel").value = v.buttonLabel;
  input("enabled").checked = v.enabled;
  discovered = hasEndpoints ? (presetIssuer(presetById(chosen.id), chosen.tenant) ?? v.issuer) : "";
  testButton.hidden = !view.sso && !view.draft;
  $("#o-tester").hidden = testButton.hidden || !testsPassword();
  remove.hidden = !view.canApprove || (!view.sso && !view.draft);
  // With a change waiting, approving it is the usual way; saving the form replaces it.
  save.classList.toggle("secondary", !!view.draft && view.canApprove);
  clean = snapshot();
}

// ── the draft ──

function drawDraft(): void {
  const d = view.draft;
  $("#draft").hidden = !d;
  if (!d) return;
  $("#draft-by").textContent = t("ssoDraftBy", { name: d.createdBy.name || d.createdBy.id, time: fmtTime(d.createdAt) });
  const cell = (text: string) => (text ? el("code", text) : el("span", t("detailNone"), "muted"));
  const cols: Column<Difference>[] = [
    { key: "ssoField", title: (x) => (x.claim ? `${t("ssoClaims")} · ${t(x.key)}` : t(x.key)), lines: 1 },
    { key: "ssoLive", cell: (x) => cell(x.live) },
    { key: "ssoNew", cell: (x) => cell(x.draft) },
  ];
  $("#draft-diff").replaceChildren(table(cols, differences(view.sso, d), (x) => x.key));
  approve.hidden = !view.canApprove;
}

function drawResult(): void {
  const section = $("#result");
  section.hidden = !result && !resultError;
  if (section.hidden) return;
  const body = $("#result-body");
  if (!result) {
    const gone = resultError instanceof ApiError && resultError.status === 404;
    return body.replaceChildren(el("p", gone ? t("ssoTestGone") : errorText(resultError), "msg error"));
  }
  body.replaceChildren(...testNodes(result, el, { t, errorText: errorTextOf }));
}

function render(next: SsoView): void {
  view = next;
  show(msg, "");
  show(draftMsg, "");
  drawDraft();
  fill();
  form.hidden = false;
}

async function load(): Promise<boolean> {
  $("#load-failed").replaceChildren();
  status.hidden = false;
  try {
    const [schools, settings] = await Promise.all([allSchools(), api<SsoView>(...calls.view)]);
    record = schools.find((s) => s.id === school);
    render(settings);
    status.hidden = true;
    return true;
  } catch (e) {
    status.hidden = true;
    $("#load-failed").replaceChildren(failNote(e, load));
    return false;
  }
}

// ── discovery ──

/** Ask for the issuer's endpoints and put them in the form. False: refused, and said at the form. */
async function discover(): Promise<boolean> {
  const issuer = values().issuer.trim();
  if (!issuer) {
    const tenant = !$("#o-tenant-wrap").hidden;
    refuse(tenant ? "tenant" : "issuer", t("ssoRequired"));
    return false;
  }
  show(msg, "");
  let done = false;
  await act(
    discoverButton,
    async () => {
      try {
        const found = await api<Record<(typeof ENDPOINTS)[number]["id"], string | null>>(...calls.discover(issuer));
        for (const e of ENDPOINTS) input(e.id).value = found[e.id] ?? "";
        discovered = issuer;
        done = true;
        show(msg, t("ssoDiscovered"), "ok");
      } catch (e) {
        if (!sayField(e)) throw e;
      }
    },
    (text) => show(msg, text, "error"),
    [save],
  );
  return done;
}

/** Say what is wrong at the form, mark the field and go to it. */
function refuse(field: string, text: string): void {
  show(msg, text, "error");
  for (const marked of form.querySelectorAll("[aria-invalid]")) marked.removeAttribute("aria-invalid");
  const node = document.querySelector<HTMLElement>(`#o-${field}`);
  if (!node) return;
  // A field of a preset is not on screen: the message is enough then.
  const fold = node.closest("details");
  if (fold) fold.open = true;
  node.setAttribute("aria-invalid", "true");
  (node.matches("input") ? node : node.querySelector("input"))?.focus();
}

// A marked field is being corrected: the mark goes, the next check says whether it is right now.
form.addEventListener("input", (ev) => (ev.target as Element).closest("[aria-invalid]")?.removeAttribute("aria-invalid"));

function sayField(e: unknown): boolean {
  const bad = e instanceof ApiError ? fieldError(e.body.fields as Record<string, string> | undefined) : undefined;
  if (!bad) return false;
  refuse(bad.field, t(bad.key));
  return true;
}

// ── acting ──

/** Somebody else changed the settings meanwhile: show what is there now and say so. */
async function changedMeanwhile(e: unknown): Promise<boolean> {
  if (!(e instanceof ApiError) || e.code !== "common.errConflict") return false;
  await load();
  say(t("ssoChanged"), "error");
  return true;
}

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (save.disabled) return;
  const preset = presetById(provider.value);
  const chosen = way.value as Way;
  const provided = chosen === "redirect" || chosen === "oauth";
  if (provided && preset.issuer !== null && (values().issuer.trim() !== discovered || !input(chosen === "oauth" ? "tokenEndpoint" : "authorizationEndpoint").value)) {
    if (!(await discover())) return;
  }
  const required =
    chosen === "redirect" ? [...ENDPOINTS.slice(0, 2).map((e) => e.id), "clientId"] : chosen === "oauth" ? ["tokenEndpoint", "clientId"] : chosen === "http" ? ["url"] : ["host"];
  const missing = required.find((f) => !input(f).value.trim());
  if (missing) return refuse(missing, t("ssoRequired"));
  if (view.canApprove && view.draft && !(await ask(t("save"), t("ssoSaveOverDraft"), t("save")))) return;
  show(msg, "");
  await act(
    save,
    async () => {
      try {
        render(await api<SsoView>(...calls.save(bodyOf(values(), offersOwn(view)))));
      } catch (e) {
        if (sayField(e) || (await changedMeanwhile(e))) return;
        throw e;
      }
      say(t(view.draft ? "ssoSentForApproval" : "saved"));
    },
    (text) => show(msg, text, "error"),
    [testButton, remove, approve, discard],
  );
});

approve.addEventListener("click", async () => {
  const draft = view.draft;
  if (!draft || !(await ask(t("approve"), t("ssoApproveConfirm"), t("approve"), false))) return;
  await act(
    approve,
    async () => {
      try {
        render(await api<SsoView>(...calls.approve(draft)));
      } catch (e) {
        const bad = e instanceof ApiError ? fieldError(e.body.fields as Record<string, string> | undefined) : undefined;
        if (bad) return show(draftMsg, t(bad.key), "error");
        if (await changedMeanwhile(e)) return;
        throw e;
      }
      say(t("ssoApproved"));
    },
    (text) => show(draftMsg, text, "error"),
    [discard, save],
  );
});

discard.addEventListener("click", async () => {
  if (!(await ask(t("ssoDiscard"), t("ssoDiscardConfirm"), t("ssoDiscard")))) return;
  await act(
    discard,
    async () => {
      await api(...calls.discard);
      say(t("ssoDiscarded"));
      await load();
    },
    (text) => show(draftMsg, text, "error"),
    [approve, save],
  );
});

remove.addEventListener("click", async () => {
  if (!(await ask(t("schoolSsoRemove"), t("schoolSsoRemoveConfirm"), t("remove")))) return;
  await act(
    remove,
    async () => {
      await api(...calls.remove);
      say(t("saved"));
      await load();
    },
    (text) => show(msg, text, "error"),
    [save, testButton],
  );
});

testButton.addEventListener("click", async () => {
  if (snapshot() !== clean && !(await ask(t("ssoTest"), t("ssoTestUnsaved"), t("ssoTest")))) return;
  show(msg, "");
  const account = input("testAccount").value.trim();
  const password = input("testPassword").value;
  if (testsPassword() && (!account || !password)) return refuse(account ? "testPassword" : "testAccount", t("ssoRequired"));
  await act(
    testButton,
    async () => {
      if (!testsPassword()) {
        const { location: there } = await api<{ location: string }>(...calls.test);
        return location.assign(there);
      }
      input("testPassword").value = "";
      result = (await api<{ result: TestResult }>(...calls.testPassword(account, password))).result;
      resultError = undefined;
      drawResult();
      $("#result-title").focus();
    },
    (text) => show(msg, text, "error"),
    [save],
  );
});

function changeProvider(): void {
  drawProvider();
  // The endpoints of another provider are not this one's.
  if (presetById(provider.value).issuer !== null) {
    for (const e of ENDPOINTS) input(e.id).value = "";
    input("issuer").value = "";
    discovered = "";
    if (provider.value === "google") void discover();
  }
}
provider.addEventListener("change", changeProvider);
discoverButton.addEventListener("click", () => void discover());

way.addEventListener("change", () => {
  // Settings never saved: the claim names usual for this way, and its own choice of what is sent as the account.
  if (!view.sso && !view.draft) {
    const names = defaultClaims(way.value as Way);
    for (const c of CLAIMS) $<HTMLInputElement>(`#o-claim-${c.id}`).value = names[c.id] ?? "";
    input("account").value = way.value === "ldap" ? "local" : "address";
  }
  drawWay();
});
for (const id of ["auth", "bind"]) input(id).addEventListener("change", drawWay);
input("pattern").addEventListener("input", drawWay);

const redirect = input("redirect");
redirect.value = `${location.origin}/account/api/sso/callback`;
$("#o-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(redirect.value);
    say(t("ssoCopied"));
  } catch {
    redirect.select(); // no clipboard: it is ready to be copied by hand
  }
});

onLangChange(() => {
  if (!view) return;
  drawDraft();
  drawResult();
  drawWay();
  show(msg, "");
});

if ((await load()) && testId !== null) {
  try {
    result = await api<TestResult>(...calls.result(testId));
  } catch (e) {
    resultError = e;
  }
  drawResult();
  $("#result-title").focus();
}
