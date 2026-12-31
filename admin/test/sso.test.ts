import { describe, expect, it } from "vitest";
import { DICTS as STRICT, translate } from "../src/i18n";
import { bodyOf, differences, fieldError, offersOwn, ssoCalls, valuesOf, type Draft, type Live, type SsoView } from "../src/lib/sso-form";
import { PRESETS, presetById, presetForPassword, presetIssuer, presetOf } from "../src/lib/sso-presets";
import { problemText, testNodes, type Make, type TestResult } from "../src/lib/sso-test";

const DICTS: { en: Record<string, string> } = STRICT;

describe("providers", () => {
  it("fills the issuer from the preset, with the tenant for Entra", () => {
    expect(PRESETS.map((p) => p.id)).toEqual(["google", "entra", "oidc", "custom"]);
    expect(presetIssuer(presetById("google"), "")).toBe("https://accounts.google.com");
    expect(presetIssuer(presetById("entra"), " 1111-22 ")).toBe("https://login.microsoftonline.com/1111-22/v2.0");
    expect(presetIssuer(presetById("entra"), "")).toBe("");
    expect(presetIssuer(presetById("oidc"), "")).toBeUndefined();
    expect(presetIssuer(presetById("custom"), "")).toBeUndefined();
    for (const p of PRESETS) expect(DICTS.en[p.key]).toBeTruthy();
  });
  it("recognises the preset of stored settings", () => {
    expect(presetOf("https://accounts.google.com", true)).toEqual({ id: "google", tenant: "" });
    expect(presetOf("https://login.microsoftonline.com/abc/v2.0", true)).toEqual({ id: "entra", tenant: "abc" });
    expect(presetOf("https://sso.school.edu", true)).toEqual({ id: "oidc", tenant: "" });
    expect(presetOf(null, true)).toEqual({ id: "custom", tenant: "" });
    expect(presetOf(null, false)).toEqual({ id: "google", tenant: "" });
    // A password is never on its way to a provider nobody chose.
    expect(PRESETS.map((p) => presetForPassword(p.id))).toEqual(["oidc", "oidc", "oidc", "custom"]);
  });
});

const trust = {
  issuer: "https://sso.school.edu",
  authorizationEndpoint: "https://sso.school.edu/a",
  tokenEndpoint: "https://sso.school.edu/t",
  userinfoEndpoint: null,
  jwksUri: "https://sso.school.edu/k",
  clientId: "uni",
  scopes: "openid email profile",
  claims: { subject: "sub", email: "email", name: "name" },
  emailDomains: ["a.edu", "b.edu"],
  hasSecret: true,
};
const live: Live = { ...trust, enabled: true, buttonLabel: "School" };
const draft: Draft = { ...trust, version: 7, createdAt: 1, createdBy: { id: "u", name: "Li" } };

describe("a change waiting for approval", () => {
  it("shows only what differs", () => {
    expect(differences(live, { ...draft, emailDomains: ["b.edu", "a.edu"] })).toEqual([]);
    expect(differences(live, { ...draft, clientId: "new", claims: { ...draft.claims, email: "upn" } })).toEqual([
      { key: "ssoClientId", live: "uni", draft: "new" },
      { key: "ssoClaimEmail", claim: true, live: "email", draft: "upn" },
    ]);
  });
  it("shows every set field of settings that were never approved", () => {
    const rows = differences(null, draft);
    expect(rows.map((r) => r.key)).toContain("ssoClientId");
    expect(rows.every((r) => r.live === "" && r.draft !== "")).toBe(true);
  });
  it("approves the version that was shown", () => {
    expect(ssoCalls("tku").approve(draft)).toEqual(["POST", "/admin/schools/tku/sso/draft/approve", { version: 7 }]);
  });
  it("fills the form with the draft's trust fields and the live switch and label", () => {
    const v = valuesOf({ sso: live, draft: { ...draft, clientId: "new" }, canApprove: false });
    expect([v.clientId, v.enabled, v.buttonLabel, v.clientSecret]).toEqual(["new", true, "School", ""]);
  });
});

describe("saving", () => {
  const view: SsoView = { sso: null, draft: null, canApprove: false };
  it("offers neither the switch nor the label to a school without approved settings", () => {
    expect(offersOwn(view)).toBe(false);
    expect(offersOwn({ ...view, canApprove: true })).toBe(true);
    expect(offersOwn({ ...view, sso: live })).toBe(true);
    const body = bodyOf({ ...valuesOf(view), enabled: true, buttonLabel: "x" }, false);
    expect(body.enabled).toBe(false);
    expect("buttonLabel" in body).toBe(false);
  });
  it("sends a secret only when one was typed, and no empty claim", () => {
    const v = valuesOf({ ...view, sso: live });
    expect("clientSecret" in bodyOf(v, true)).toBe(false);
    expect(bodyOf({ ...v, clientSecret: "s", claims: { subject: "sub", affiliation: " " } }, true)).toMatchObject({ clientSecret: "s", claims: { subject: "sub" }, userinfoEndpoint: null });
  });
  it("says which field was refused", () => {
    expect(fieldError({ clientSecret: "required: the token endpoint moved to another origin" })).toEqual({ field: "clientSecret", key: "schoolSsoSecretAgain" });
    expect(fieldError({ issuer: "discovery failed" })).toEqual({ field: "issuer", key: "ssoDiscoveryFailed" });
    expect(fieldError({ tokenEndpoint: "not allowed" })).toEqual({ field: "tokenEndpoint", key: "ssoAddressRefused" });
    expect(fieldError(undefined)).toBeUndefined();
  });
});

/** An element that only records; writing markup to it is an error. */
interface Fake {
  tag: string;
  textContent: string;
  children: Fake[];
  append(...c: Fake[]): void;
}
const make = ((tag: string, text = "") => {
  const node: Fake = { tag, textContent: text, children: [], append: (...c) => void node.children.push(...c) };
  Object.defineProperty(node, "innerHTML", { set: () => { throw new Error("innerHTML"); } });
  return node;
}) as unknown as Make;
const all = (n: Fake): Fake[] => [n, ...n.children.flatMap(all)];
const words = { t: (k: string) => translate("en", k), errorText: (c: string) => `error:${c}` };

describe("a test sign-in's result", () => {
  const hostile = '<img src=x onerror="alert(1)">';
  const result: TestResult = {
    claims: { [hostile]: hostile, verified: true },
    mapped: { subject: hostile, email: hostile, name: hostile, affiliation: null, inDomains: false },
    problem: "auth.errSchoolSsoFailed",
  };
  it("puts everything the school's server sent into text, and nothing else into tags", () => {
    const nodes = (testNodes(result, make, words) as unknown as Fake[]).flatMap(all);
    expect(nodes.filter((n) => n.textContent === hostile).length).toBe(5);
    expect(nodes.every((n) => ["p", "dl", "div", "dt", "dd", "details", "summary"].includes(n.tag))).toBe(true);
  });
  it("names the first problem as a sentence", () => {
    expect(problemText(result, words)).toBe(DICTS.en.ssoTestUnproven);
    expect(problemText({ ...result, problem: "changed" }, words)).toBe(DICTS.en.ssoTestChanged);
    expect(problemText({ ...result, mapped: null }, words)).toBe("error:auth.errSchoolSsoFailed");
    expect(problemText({ ...result, problem: null }, words)).toBeNull();
  });
  it("is never written as markup anywhere in the console", () => {
    const sources = import.meta.glob("../src/**/*.{ts,astro}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    for (const [file, text] of Object.entries(sources)) expect([file, /\.(inner|outer)HTML\b|insertAdjacentHTML|set:html/.test(text)]).toEqual([file, false]);
  });
});

describe("the password way", () => {
  const stored: Live = {
    ...trust,
    enabled: true,
    buttonLabel: null,
    way: "password",
    password: { kind: "ldap", host: "ldap.school.edu", port: 636, bind: "pattern", pattern: "uid={account},dc=a", account: "local" },
  };

  it("sends only what its way uses", () => {
    const v = valuesOf({ sso: stored, draft: null, canApprove: false });
    expect(v.way).toBe("ldap");
    const body = bodyOf({ ...v, clientSecret: "" }, false);
    expect(body).toMatchObject({
      way: "password",
      password: { kind: "ldap", host: "ldap.school.edu", pattern: "uid={account},dc=a" },
      authorizationEndpoint: "",
      tokenEndpoint: "",
      clientId: "",
      issuer: null,
    });
    expect(bodyOf({ ...v, way: "redirect" }, false)).toMatchObject({ way: "redirect", password: null, tokenEndpoint: trust.tokenEndpoint });
    expect(bodyOf({ ...v, way: "oauth" }, false)).toMatchObject({ way: "password", password: { kind: "oauth" }, authorizationEndpoint: "", tokenEndpoint: trust.tokenEndpoint });
  });
  it("shows a change of way, and marks the address fields the server refuses", () => {
    const rows = differences(trust, stored);
    expect(rows.map((r) => r.key)).toContain("ssoWay");
    for (const field of ["url", "host"]) expect(fieldError({ [field]: "not allowed" })).toEqual({ field, key: "ssoAddressRefused" });
  });
  it("tests with an account and a password of the administrator's own", () => {
    expect(ssoCalls("tku").testPassword("me@a.edu", "pw")).toEqual(["POST", "/admin/schools/tku/sso/test", { account: "me@a.edu", password: "pw" }]);
  });
});
