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

export interface Trust {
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

export interface Values extends Omit<Trust, "hasSecret" | "issuer" | "userinfoEndpoint" | "jwksUri"> {
  issuer: string;
  userinfoEndpoint: string;
  jwksUri: string;
  enabled: boolean;
  buttonLabel: string;
  /** Typed here; "" keeps the stored one. */
  clientSecret: string;
}

/** What the form starts with: the draft's trust fields when one waits (saving the live values again drops it), else the live ones. */
export function valuesOf({ sso, draft }: SsoView): Values {
  const trust = draft ?? sso;
  return {
    issuer: trust?.issuer ?? "",
    authorizationEndpoint: trust?.authorizationEndpoint ?? "",
    tokenEndpoint: trust?.tokenEndpoint ?? "",
    userinfoEndpoint: trust?.userinfoEndpoint ?? "",
    jwksUri: trust?.jwksUri ?? "",
    clientId: trust?.clientId ?? "",
    scopes: trust?.scopes ?? "openid email profile",
    claims: trust?.claims ?? Object.fromEntries(CLAIMS.filter((c) => c.fallback).map((c) => [c.id, c.fallback])),
    emailDomains: trust?.emailDomains ?? [],
    enabled: sso?.enabled ?? false,
    buttonLabel: sso?.buttonLabel ?? "",
    clientSecret: "",
  };
}

export function bodyOf(v: Values, own: boolean): Record<string, unknown> {
  return {
    enabled: own && v.enabled,
    ...(own ? { buttonLabel: v.buttonLabel.trim() || null } : {}),
    issuer: v.issuer.trim() || null,
    authorizationEndpoint: v.authorizationEndpoint.trim(),
    tokenEndpoint: v.tokenEndpoint.trim(),
    userinfoEndpoint: v.userinfoEndpoint.trim() || null,
    jwksUri: v.jwksUri.trim() || null,
    clientId: v.clientId.trim(),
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
    { key: "ssoIssuer", of: (t) => t.issuer ?? "" },
    ...ENDPOINTS.map((e) => ({ key: e.key, of: (t: Trust) => t[e.id] ?? "" })),
    { key: "ssoClientId", of: (t) => t.clientId },
    { key: "ssoScopes", of: (t) => t.scopes },
    ...CLAIMS.map((c) => ({ key: c.key, claim: true as const, of: (t: Trust) => t.claims[c.id] ?? "" })),
    { key: "schoolDomains", of: (t) => [...t.emailDomains].sort().join(", ") },
  ];
  return fields.map((f) => ({ key: f.key, ...(f.claim ? { claim: f.claim } : {}), live: live ? f.of(live) : "", draft: f.of(draft) })).filter((d) => d.live !== d.draft);
}

/** A refused save (`error.fields` of common.errValidation): which field, and what to say about it. */
export function fieldError(fields: Record<string, string> | undefined): { field: string; key: string } | undefined {
  const [field, why] = Object.entries(fields ?? {})[0] ?? [];
  if (!field) return undefined;
  const key =
    field === "emailDomains" ? "schoolSsoDomainsForeign"
    : field === "clientSecret" && why?.startsWith("required") ? "schoolSsoSecretAgain"
    : why === "required with jwksUri" ? "ssoIssuerNeeded"
    : why === "needs jwksUri or userinfoEndpoint" ? "ssoNeedsKeys"
    : why === "discovery failed" ? "ssoDiscoveryFailed"
    : why === "the document names another issuer" ? "ssoIssuerMismatch"
    : field === "issuer" || ENDPOINTS.some((e) => e.id === field) ? "ssoAddressRefused"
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
    result: (testId: string) => ["GET", `${at}/test/${encodeURIComponent(testId)}`] as const,
  };
}
