// The sign-in settings as the form holds them, and what differs between the live ones and a draft. No DOM (test/sso.test.ts).
// Shapes: api/src/services/sso-settings.ts (ssoInput, getSsoView).

export const CLAIMS = [
  { id: "subject", key: "ssoClaimSubject", fallback: "sub" },
  { id: "email", key: "ssoClaimEmail", fallback: "email" },
  { id: "name", key: "ssoClaimName", fallback: "name" },
  { id: "given_name", key: "ssoClaimGiven", fallback: "given_name" },
  { id: "family_name", key: "ssoClaimFamily", fallback: "family_name" },
  { id: "affiliation", key: "ssoClaimAffiliation", fallback: "" },
] as const;

export const ENDPOINTS = [
  { id: "authorizationEndpoint", key: "schoolSsoAuth" },
  { id: "tokenEndpoint", key: "schoolSsoToken" },
  { id: "userinfoEndpoint", key: "ssoUserinfo" },
  { id: "jwksUri", key: "ssoJwks" },
] as const;

/** What the form's first choice picks: the school's own sign-in page, or one of the ways a password is checked there. */
export const WAYS = [
  { id: "redirect", key: "ssoWayRedirect" },
  { id: "http", key: "ssoWayHttp" },
  { id: "oauth", key: "ssoWayOauth" },
  { id: "ldap", key: "ssoWayLdap" },
] as const;
export type Way = (typeof WAYS)[number]["id"];

/** A directory's usual attribute names, where a provider's claims differ. */
export const LDAP_CLAIMS: Record<string, string> = { subject: "uid", email: "mail", name: "displayName", given_name: "givenName", family_name: "sn" };
export const defaultClaims = (way: Way): Record<string, string> =>
  way === "ldap" ? { ...LDAP_CLAIMS } : Object.fromEntries(CLAIMS.filter((c) => c.fallback).map((c) => [c.id, c.fallback]));

/** The password ways' own fields, each as the text of its control; `id` is also the name the API refuses it by. */
export const PASSWORD_FIELDS = [
  { id: "url", key: "ssoUrl", fallback: "" },
  { id: "format", key: "ssoFormat", fallback: "json" },
  { id: "accountField", key: "ssoAccountField", fallback: "username" },
  { id: "passwordField", key: "ssoPasswordField", fallback: "password" },
  { id: "extra", key: "ssoExtra", fallback: "" },
  { id: "auth", key: "ssoServerAuth", fallback: "none" },
  { id: "headerName", key: "ssoHeaderName", fallback: "" },
  { id: "successField", key: "ssoSuccessField", fallback: "" },
  { id: "successValue", key: "ssoSuccessValue", fallback: "" },
  { id: "wrongStatuses", key: "ssoWrongStatuses", fallback: "400, 401, 403" },
  { id: "host", key: "ssoHost", fallback: "" },
  { id: "port", key: "ssoPort", fallback: "636" },
  { id: "bind", key: "ssoBind", fallback: "pattern" },
  { id: "pattern", key: "ssoPattern", fallback: "" },
  { id: "bindDn", key: "ssoBindDn", fallback: "" },
  { id: "baseDn", key: "ssoBaseDn", fallback: "" },
  { id: "filter", key: "ssoFilter", fallback: "(uid={account})" },
  { id: "account", key: "ssoSentAccount", fallback: "" },
] as const;
export type PasswordValues = Record<(typeof PASSWORD_FIELDS)[number]["id"], string>;

/** `password` of the API's settings (api/src/lib/school-password-settings.ts). */
export type PasswordSettings = Record<string, unknown> & { kind: Exclude<Way, "redirect"> };

export interface Trust {
  way?: "redirect" | "password";
  password?: PasswordSettings | null;
  issuer: string | null;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string | null;
  jwksUri: string | null;
  clientId: string;
  scopes: string;
  claims: Record<string, string | undefined>;
  emailDomains: string[];
  hasSecret: boolean;
}
export type Live = Trust & { enabled: boolean; buttonLabel: string | null };
export type Draft = Trust & { version: number; createdAt: number; createdBy: { id: string; name: string } };
export interface SsoView {
  sso: Live | null;
  draft: Draft | null;
  canApprove: boolean;
}

/** Without approved settings a school's sign-in cannot be switched on and its button label is not kept: neither is offered. */
export const offersOwn = (view: SsoView): boolean => view.canApprove || view.sso !== null;

export interface Values extends Omit<Trust, "hasSecret" | "issuer" | "userinfoEndpoint" | "jwksUri" | "way" | "password"> {
  way: Way;
  pw: PasswordValues;
  issuer: string;
  userinfoEndpoint: string;
  jwksUri: string;
  enabled: boolean;
  buttonLabel: string;
  /** Typed here; "" keeps the stored one. */
  clientSecret: string;
}

const wayOf = (t: Trust | null): Way => (t?.way === "password" && t.password ? t.password.kind : "redirect");
const accountDefault = (way: Way): string => (way === "ldap" ? "local" : "address");

/** A stored field as its control's text. */
function textOf(id: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.join(", ");
  if (id === "extra") return Object.entries(value as Record<string, string>).map(([k, v]) => `${k}=${v}`).join("\n");
  return String(value);
}

function passwordValues(t: Trust | null): PasswordValues {
  const stored = t?.password ?? {};
  return Object.fromEntries(
    PASSWORD_FIELDS.map((f) => [f.id, f.id in stored ? textOf(f.id, (stored as Record<string, unknown>)[f.id]) : f.id === "account" ? accountDefault(wayOf(t)) : f.fallback]),
  ) as PasswordValues;
}

/** The API's `password` object of the chosen way; null for the redirect. */
function passwordOf(way: Way, v: PasswordValues): PasswordSettings | null {
  if (way === "redirect") return null;
  const account = v.account || accountDefault(way);
  const or = (x: string) => x.trim() || null;
  if (way === "oauth") return { kind: way, account };
  if (way === "ldap")
    return { kind: way, host: v.host.trim(), port: Number(v.port) || 636, bind: v.bind, pattern: or(v.pattern), bindDn: or(v.bindDn), baseDn: or(v.baseDn), filter: v.filter.trim(), account };
  const extra = v.extra.split("\n").flatMap((line) => {
    const at = line.indexOf("=");
    return at > 0 ? [[line.slice(0, at).trim(), line.slice(at + 1).trim()]] : [];
  });
  return {
    kind: way,
    url: v.url.trim(),
    format: v.format,
    accountField: v.accountField.trim(),
    passwordField: v.passwordField.trim(),
    extra: Object.fromEntries(extra),
    auth: v.auth,
    headerName: or(v.headerName),
    successField: or(v.successField),
    successValue: or(v.successValue),
    wrongStatuses: v.wrongStatuses.split(/[\s,]+/).filter(Boolean).map(Number),
    account,
  };
}

/** What the form starts with: the draft's trust fields when one waits (saving the live values again drops it), else the live ones. */
export function valuesOf({ sso, draft }: SsoView): Values {
  const trust = draft ?? sso;
  return {
    way: wayOf(trust),
    pw: passwordValues(trust),
    issuer: trust?.issuer ?? "",
    authorizationEndpoint: trust?.authorizationEndpoint ?? "",
    tokenEndpoint: trust?.tokenEndpoint ?? "",
    userinfoEndpoint: trust?.userinfoEndpoint ?? "",
    jwksUri: trust?.jwksUri ?? "",
    clientId: trust?.clientId ?? "",
    scopes: trust?.scopes ?? "openid email profile",
    claims: trust?.claims ?? defaultClaims("redirect"),
    emailDomains: trust?.emailDomains ?? [],
    enabled: sso?.enabled ?? false,
    buttonLabel: sso?.buttonLabel ?? "",
    clientSecret: "",
  };
}

export function bodyOf(v: Values, own: boolean): Record<string, unknown> {
  // What the chosen way has no use for is not sent, whatever is left in a hidden field.
  const provider = v.way === "redirect" || v.way === "oauth";
  const at = (x: string) => (provider ? x.trim() : "");
  return {
    enabled: own && v.enabled,
    ...(own ? { buttonLabel: v.buttonLabel.trim() || null } : {}),
    way: v.way === "redirect" ? "redirect" : "password",
    password: passwordOf(v.way, v.pw),
    issuer: at(v.issuer) || null,
    authorizationEndpoint: v.way === "redirect" ? v.authorizationEndpoint.trim() : "",
    tokenEndpoint: at(v.tokenEndpoint),
    userinfoEndpoint: at(v.userinfoEndpoint) || null,
    jwksUri: at(v.jwksUri) || null,
    clientId: at(v.clientId),
    ...(v.clientSecret ? { clientSecret: v.clientSecret } : {}),
    scopes: v.scopes.trim(),
    // A field left empty takes the API's usual name.
    claims: Object.fromEntries(Object.entries(v.claims).flatMap(([k, x]) => (x?.trim() ? [[k, x.trim()]] : []))),
    emailDomains: v.emailDomains,
  };
}

export interface Difference {
  /** Dictionary key of the field's name. */
  key: string;
  /** It says which claim to read for that field, not the field itself. */
  claim?: true;
  /** "" = not set. */
  live: string;
  draft: string;
}

/** Only the trust fields that differ, as text. Without approved settings: the ones the draft sets. The order of domains says nothing. */
export function differences(live: Trust | null, draft: Trust): Difference[] {
  const fields: { key: string; claim?: true; of: (t: Trust) => string }[] = [
    { key: "ssoWay", of: wayOf },
    ...PASSWORD_FIELDS.map((f) => ({ key: f.key, of: (t: Trust) => textOf(f.id, t.password?.[f.id]) })),
    { key: "ssoIssuer", of: (t) => t.issuer ?? "" },
    ...ENDPOINTS.map((e) => ({ key: e.key, of: (t: Trust) => t[e.id] ?? "" })),
    { key: "ssoClientId", of: (t) => t.clientId },
    { key: "ssoScopes", of: (t) => t.scopes },
    ...CLAIMS.map((c) => ({ key: c.key, claim: true as const, of: (t: Trust) => t.claims[c.id] ?? "" })),
    { key: "schoolDomains", of: (t) => [...t.emailDomains].sort().join(", ") },
  ];
  // The redirect is what there is without a choice: it is not a set field of settings never approved.
  const before = (f: (typeof fields)[number]) => (live ? f.of(live) : f.key === "ssoWay" ? "redirect" : "");
  return fields.map((f) => ({ key: f.key, ...(f.claim ? { claim: f.claim } : {}), live: before(f), draft: f.of(draft) })).filter((d) => d.live !== d.draft);
}

/** A refused save (`error.fields` of common.errValidation): which field, and what to say about it. */
export function fieldError(fields: Record<string, string> | undefined): { field: string; key: string } | undefined {
  const [field, why] = Object.entries(fields ?? {})[0] ?? [];
  if (!field) return undefined;
  const key =
    why === "required" ? "ssoRequired"
    : why === "takes any password" ? "ssoTestAnyPassword"
    : field === "emailDomains" ? "schoolSsoDomainsForeign"
    : field === "clientSecret" && why?.startsWith("required") ? "schoolSsoSecretAgain"
    : why === "required with jwksUri" ? "ssoIssuerNeeded"
    : why === "needs jwksUri or userinfoEndpoint" ? "ssoNeedsKeys"
    : why === "discovery failed" ? "ssoDiscoveryFailed"
    : why === "the document names another issuer" ? "ssoIssuerMismatch"
    : field === "issuer" || field === "url" || field === "host" || ENDPOINTS.some((e) => e.id === field) ? "ssoAddressRefused"
    : "ssoFieldRefused";
  return { field, key };
}

/** The calls of one school's sign-in settings, under /admin. Approving names the version that was shown: another one is refused (409). */
export function ssoCalls(schoolId: string) {
  const at = `/admin/schools/${encodeURIComponent(schoolId)}/sso`;
  return {
    view: ["GET", at] as const,
    save: (body: Record<string, unknown>) => ["PUT", at, body] as const,
    remove: ["DELETE", at] as const,
    approve: (draft: Pick<Draft, "version">) => ["POST", `${at}/draft/approve`, { version: draft.version }] as const,
    discard: ["DELETE", `${at}/draft`] as const,
    discover: (issuer: string) => ["POST", `${at}/discover`, { issuer }] as const,
    test: ["POST", `${at}/test`] as const,
    /** A password way's test: the account and password are used once, and the result comes back with the answer. */
    testPassword: (account: string, password: string) => ["POST", `${at}/test`, { account, password }] as const,
    result: (testId: string) => ["GET", `${at}/test/${encodeURIComponent(testId)}`] as const,
  };
}
