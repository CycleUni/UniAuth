/**
 * Sign in with the school's account (docs/00-concept.md §5.2, ported from UniCou §22.20): OAuth 2.0 authorization code + PKCE
 * against the school's provider, OpenID Connect when it has one. The flow (state, nonce, PKCE verifier) is bound to the browser
 * that started it by a cookie and can be consumed once. The person is read from a verified ID token and/or the userinfo
 * endpoint; an existing account is matched by e-mail only for the school's own mailbox domains.
 */
import { z } from 'zod';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { verifyIdToken } from '../lib/oidc';
import { s256 } from '../lib/pkce';
import { isCurrentSeal, seal, unseal } from '../lib/seal';
import { MINUTE, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { audit } from './audit';
import { completeSignIn } from './signin';
import type { SchoolClaims } from './sessions';
import { findById, findLiveByEmail, invalidateAllSessions, type UserRow } from './users';

const FLOW_TTL = 10 * MINUTE;
const PROVIDER_TIMEOUT_MS = 8000;
export const CALLBACK_PATH = '/account/api/sso/callback';

export const claimMap = z.object({
  subject: z.string().min(1).max(60).default('sub'),
  email: z.string().min(1).max(60).default('email'),
  name: z.string().min(1).max(60).default('name'),
  /** Accepted so a saved configuration still parses; UniAuth no longer reads the student number from the school (docs/14 §3). */
  student_no: z.string().min(1).max(60).optional(),
  affiliation: z.string().min(1).max(60).optional(),
});
export type ClaimMap = z.infer<typeof claimMap>;

export interface SsoConfig {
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
  claims: ClaimMap;
  emailDomains: string[];
}

interface SsoRow {
  school_id: string;
  enabled: number;
  button_label: string | null;
  issuer: string | null;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string | null;
  jwks_uri: string | null;
  client_id: string;
  client_secret_sealed: string | null;
  scopes: string;
  claims_json: string;
  email_domains_json: string;
}

const toConfig = (r: SsoRow): SsoConfig => ({
  schoolId: r.school_id,
  enabled: r.enabled === 1,
  buttonLabel: r.button_label,
  issuer: r.issuer,
  authorizationEndpoint: r.authorization_endpoint,
  tokenEndpoint: r.token_endpoint,
  userinfoEndpoint: r.userinfo_endpoint,
  jwksUri: r.jwks_uri,
  clientId: r.client_id,
  hasSecret: r.client_secret_sealed !== null,
  scopes: r.scopes,
  claims: claimMap.parse(JSON.parse(r.claims_json)),
  emailDomains: JSON.parse(r.email_domains_json) as string[],
});

const loadRow = (env: Env, schoolId: string) =>
  env.UNIAUTH_DB.prepare('SELECT * FROM school_sso WHERE school_id = ?').bind(schoolId).first<SsoRow>();

export async function getSso(env: Env, schoolId: string): Promise<SsoConfig | null> {
  const row = await loadRow(env, schoolId);
  return row ? toConfig(row) : null;
}

async function loadEnabled(env: Env, schoolId: string): Promise<{ config: SsoConfig; secret: string | null }> {
  const row = await loadRow(env, schoolId);
  const school = await env.UNIAUTH_DB.prepare('SELECT is_active FROM schools WHERE id = ?').bind(schoolId).first<{ is_active: number }>();
  if (!row || row.enabled !== 1 || school?.is_active !== 1) throw new AppError('auth.errSchoolSsoUnavailable');
  return { config: toConfig(row), secret: row.client_secret_sealed ? await unseal(env, row.client_secret_sealed) : null };
}

/** Schools whose sign-in is on: the sign-in page's buttons. */
export async function listSsoSchools(env: Env) {
  const { results } = await env.UNIAUTH_DB.prepare(
    'SELECT s.id, s.name, s.translations, s.region_code, o.button_label FROM school_sso o JOIN schools s ON s.id = o.school_id WHERE o.enabled = 1 AND s.is_active = 1 ORDER BY s.region_code, s.code',
  ).all<{ id: string; name: string; translations: string; region_code: string; button_label: string | null }>();
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    regionCode: r.region_code,
    translations: JSON.parse(r.translations) as Record<string, Record<string, string>>,
    buttonLabel: r.button_label,
  }));
}

// ── admin ──

const url = z
  .url()
  .max(500)
  .refine((u) => u.startsWith('https://'), 'https');
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/);
export const ssoInput = z.object({
  enabled: z.boolean(),
  buttonLabel: z.string().trim().min(1).max(40).nullable().optional(),
  issuer: url.nullable().optional(),
  authorizationEndpoint: url,
  tokenEndpoint: url,
  userinfoEndpoint: url.nullable().optional(),
  jwksUri: url.nullable().optional(),
  clientId: z.string().min(1).max(300),
  /** Write-only: left out keeps the stored one, `null` clears it. */
  clientSecret: z.string().min(1).max(500).nullable().optional(),
  scopes: z.string().min(1).max(200).default('openid email profile'),
  claims: claimMap.default({ subject: 'sub', email: 'email', name: 'name' }),
  emailDomains: z.array(domain).max(20).default([]),
});

export async function putSso(env: Env, schoolId: string, input: z.infer<typeof ssoInput>, adminId: string): Promise<SsoConfig> {
  if (!(await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM schools WHERE id = ?').bind(schoolId).first()))
    throw new AppError('common.errNotFound');
  const current = await loadRow(env, schoolId);
  if (input.enabled && !input.jwksUri && !input.userinfoEndpoint)
    throw new AppError('common.errValidation', { jwksUri: 'needs jwksUri or userinfoEndpoint' });
  if (input.jwksUri && !input.issuer) throw new AppError('common.errValidation', { issuer: 'required with jwksUri' });
  const secret =
    input.clientSecret === undefined
      ? (current?.client_secret_sealed ?? null)
      : input.clientSecret === null
        ? null
        : await seal(env, input.clientSecret);
  await env.UNIAUTH_DB.prepare(
    `INSERT INTO school_sso (school_id, enabled, button_label, issuer, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri, client_id, client_secret_sealed, scopes, claims_json, email_domains_json, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (school_id) DO UPDATE SET enabled = excluded.enabled, button_label = excluded.button_label, issuer = excluded.issuer,
       authorization_endpoint = excluded.authorization_endpoint, token_endpoint = excluded.token_endpoint, userinfo_endpoint = excluded.userinfo_endpoint,
       jwks_uri = excluded.jwks_uri, client_id = excluded.client_id, client_secret_sealed = excluded.client_secret_sealed, scopes = excluded.scopes,
       claims_json = excluded.claims_json, email_domains_json = excluded.email_domains_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  )
    .bind(
      schoolId,
      input.enabled ? 1 : 0,
      input.buttonLabel ?? null,
      input.issuer ?? null,
      input.authorizationEndpoint,
      input.tokenEndpoint,
      input.userinfoEndpoint ?? null,
      input.jwksUri ?? null,
      input.clientId,
      secret,
      input.scopes,
      JSON.stringify(input.claims),
      JSON.stringify(input.emailDomains),
      now(),
      adminId,
    )
    .run();
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.school_sso_updated',
    detail: { schoolId, enabled: input.enabled },
  });
  return (await getSso(env, schoolId)) as SsoConfig;
}

export async function deleteSso(env: Env, schoolId: string, adminId: string): Promise<void> {
  await env.UNIAUTH_DB.prepare('DELETE FROM school_sso WHERE school_id = ?').bind(schoolId).run();
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.school_sso_deleted', detail: { schoolId } });
}

// ── start / callback ──

interface Flow {
  schoolId: string;
  nonce: string;
  verifier: string;
  bindingHash: string;
  returnTo: string;
}

const flowStub = async (env: Env, state: string) =>
  env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(`sso:${await sha256Hex(state)}`));

/** A path inside the account pages to land on afterwards; anything else becomes the account home. */
export function safeReturnTo(raw: string | undefined): string {
  if (raw === undefined || !raw.startsWith('/account') || raw.startsWith('//') || raw.includes('\\') || raw.includes('\n'))
    return '/account';
  return raw.slice(0, 500);
}

export async function startSchoolSignIn(
  env: Env,
  input: { schoolId: string; returnTo?: string | undefined },
): Promise<{ location: string; binding: string }> {
  const { config } = await loadEnabled(env, input.schoolId);
  const state = randomToken();
  const nonce = randomToken(16);
  const verifier = randomToken(32);
  const binding = randomToken();
  const flow: Flow = {
    schoolId: input.schoolId,
    nonce,
    verifier,
    bindingHash: await sha256Hex(binding),
    returnTo: safeReturnTo(input.returnTo),
  };
  await (await flowStub(env, state)).put(JSON.stringify(flow), FLOW_TTL);
  const u = new URL(config.authorizationEndpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', config.clientId);
  u.searchParams.set('redirect_uri', env.SITE_ORIGIN + CALLBACK_PATH);
  u.searchParams.set('scope', config.scopes);
  u.searchParams.set('state', state);
  if (config.scopes.split(/\s+/).includes('openid')) u.searchParams.set('nonce', nonce);
  u.searchParams.set('code_challenge', await s256(verifier));
  u.searchParams.set('code_challenge_method', 'S256');
  return { location: u.toString(), binding };
}

const failed = (status?: number) => new AppError(status === 503 ? 'common.errUnavailable' : 'auth.errSchoolSsoFailed');

async function post(endpoint: string, body: URLSearchParams): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch {
    throw failed(503);
  }
  if (!res.ok) throw failed();
  try {
    return await res.json<Record<string, unknown>>();
  } catch {
    throw failed();
  }
}

/** A claim by name; "a.b" reads nested objects (some school APIs wrap the profile). */
export function claimAt(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
const asText = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : typeof v === 'number' ? String(v) : null;

/** Who signed in: the verified ID token's claims merged with the userinfo answer. An ID token is never trusted unverified. */
async function readPerson(config: SsoConfig, tokens: Record<string, unknown>, nonce: string): Promise<Record<string, unknown>> {
  let person: Record<string, unknown> = {};
  let verified = false;
  if (typeof tokens.id_token === 'string' && config.jwksUri && config.issuer) {
    try {
      person = await verifyIdToken(tokens.id_token, { certsUrl: config.jwksUri, issuers: [config.issuer], audiences: [config.clientId] });
    } catch (e) {
      throw e instanceof AppError && e.code === 'common.errUnavailable' ? e : failed();
    }
    if (person.nonce !== nonce) throw failed();
    verified = true;
  }
  if (config.userinfoEndpoint && typeof tokens.access_token === 'string') {
    let info: Record<string, unknown>;
    try {
      const res = await fetch(config.userinfoEndpoint, {
        headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`userinfo HTTP ${res.status}`);
      info = await res.json<Record<string, unknown>>();
    } catch {
      throw failed(503);
    }
    if (verified && info.sub !== undefined && info.sub !== person.sub) throw failed(); // OIDC Core §5.3.2
    person = { ...person, ...info };
    verified = true;
  }
  if (!verified) throw failed();
  return person;
}

interface SchoolProfile {
  subject: string;
  email: string;
  displayName: string;
  linkByEmail: boolean;
  school: SchoolClaims;
}

function profileOf(config: SsoConfig, person: Record<string, unknown>): SchoolProfile {
  const { claims } = config;
  const sub = asText(claimAt(person, claims.subject));
  const rawEmail = asText(claimAt(person, claims.email));
  if (!sub || !rawEmail?.includes('@')) throw new AppError('auth.errSchoolSsoNoEmail');
  const email = normalizeEmail(rawEmail);
  const name = asText(claimAt(person, claims.name)) ?? email.split('@')[0] ?? 'User';
  return {
    subject: `${config.schoolId}:${sub}`.slice(0, 255),
    email,
    displayName: Array.from(name.replace(/\s+/g, ' ')).slice(0, 50).join(''),
    linkByEmail: config.emailDomains.includes(email.slice(email.lastIndexOf('@') + 1)),
    school: {
      schoolId: config.schoolId,
      affiliation: claims.affiliation ? (asText(claimAt(person, claims.affiliation))?.slice(0, 40) ?? undefined) : undefined,
    },
  };
}

/** The account for this school identity: the one already linked, else the same-domain e-mail's account, else a new one. */
async function resolveAccount(env: Env, p: SchoolProfile): Promise<{ user: UserRow; created: boolean }> {
  const at = now();
  const owner = await env.UNIAUTH_DB.prepare("SELECT user_id FROM user_identities WHERE provider = 'sso' AND subject = ?")
    .bind(p.subject)
    .first<{ user_id: string }>();
  if (owner) {
    const user = await findById(env, owner.user_id);
    if (!user || user.deleted_at !== null) throw failed();
    await env.UNIAUTH_DB.prepare("UPDATE user_identities SET last_used_at = ? WHERE provider = 'sso' AND subject = ?")
      .bind(at, p.subject)
      .run();
    return { user, created: false };
  }
  const existing = await findLiveByEmail(env, p.email);
  if (existing) {
    // An address outside the school's own domains proves nothing about who owns the account here.
    if (!p.linkByEmail) throw failed();
    const other = await env.UNIAUTH_DB.prepare("SELECT 1 AS x FROM user_identities WHERE user_id = ? AND provider = 'sso'")
      .bind(existing.id)
      .first();
    if (other) throw new AppError('auth.errIdentityTaken');
    if (existing.email_verified_at === null) {
      // The school vouches for the mailbox: whoever registered it first (and set a password) loses that password.
      await env.UNIAUTH_DB.prepare(
        'UPDATE users SET password_hash = NULL, email_verified_at = ?, activated_at = COALESCE(activated_at, ?), updated_at = ? WHERE id = ?',
      )
        .bind(at, at, at, existing.id)
        .run();
      await invalidateAllSessions(env, existing.id);
    }
    await link(env, existing.id, p);
    await audit(env, {
      actorId: existing.id,
      actorKind: 'user',
      action: 'identity.link',
      detail: { provider: 'sso', schoolId: p.school.schoolId },
    });
    return { user: (await findById(env, existing.id)) as UserRow, created: false };
  }
  const id = uuidv7();
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO users (id, email, email_verified_at, display_name, locale, activated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(id, p.email, at, p.displayName || 'User', 'zh-TW', at, at, at)
    .run();
  await link(env, id, p);
  await audit(env, {
    actorId: id,
    actorKind: 'user',
    action: 'account.register',
    detail: { provider: 'sso', schoolId: p.school.schoolId },
  });
  return { user: (await findById(env, id)) as UserRow, created: true };
}

const link = (env: Env, userId: string, p: SchoolProfile) =>
  env.UNIAUTH_DB.prepare(
    "INSERT INTO user_identities (provider, subject, user_id, school_id, email, email_verified, created_at, last_used_at) VALUES ('sso', ?, ?, ?, ?, 1, ?, ?)",
  )
    .bind(p.subject, userId, p.school.schoolId, p.email, now(), now())
    .run();

export interface SsoResult {
  user: UserRow;
  returnTo: string;
  school: SchoolClaims;
  /** The account requires a passkey: the hosted page finishes the sign-in (not possible in a redirect). */
  needsSecondFactor: boolean;
}

export async function finishSchoolSignIn(
  env: Env,
  input: {
    state?: string | undefined;
    code?: string | undefined;
    error?: string | undefined;
    binding?: string | undefined;
    ip?: string | undefined;
  },
): Promise<SsoResult> {
  if (!input.state) throw failed();
  const raw = await (await flowStub(env, input.state)).take(); // once: a replayed or expired state finds nothing
  if (!raw) throw failed();
  const flow = JSON.parse(raw) as Flow;
  // Started in another browser: someone else's authorisation must not sign this browser in (login CSRF).
  if (!input.binding || (await sha256Hex(input.binding)) !== flow.bindingHash) throw failed();
  if (input.error || !input.code) throw failed();

  const { config, secret } = await loadEnabled(env, flow.schoolId);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: env.SITE_ORIGIN + CALLBACK_PATH,
    code_verifier: flow.verifier,
    client_id: config.clientId,
  });
  if (secret) body.set('client_secret', secret); // client_secret_post
  const tokens = await post(config.tokenEndpoint, body);
  const profile = profileOf(config, await readPerson(config, tokens, flow.nonce));
  const { user } = await resolveAccount(env, profile);
  await completeSignIn(env, user, 'sso', { ip: input.ip, deferSecondFactor: true });
  return { user, returnTo: flow.returnTo, school: profile.school, needsSecondFactor: user.passkey_required === 1 };
}

/**
 * After a SECRET_KEY rotation (or for values sealed in the old `v1` format): open every client secret that is not under the current
 * key id and seal it again, in one batch. Compare-and-set on the old value, so an administrator's edit in between wins. Daily job.
 */
export async function resealSchoolSecrets(env: Env): Promise<number> {
  const { results } = await env.UNIAUTH_DB.prepare(
    'SELECT school_id, client_secret_sealed FROM school_sso WHERE client_secret_sealed IS NOT NULL',
  ).all<{ school_id: string; client_secret_sealed: string }>();
  const stale = results.filter((r) => !isCurrentSeal(env, r.client_secret_sealed));
  if (stale.length === 0) return 0;
  const statements: D1PreparedStatement[] = [];
  for (const r of stale) {
    try {
      statements.push(
        env.UNIAUTH_DB.prepare('UPDATE school_sso SET client_secret_sealed = ? WHERE school_id = ? AND client_secret_sealed = ?').bind(
          await seal(env, await unseal(env, r.client_secret_sealed)),
          r.school_id,
          r.client_secret_sealed,
        ),
      );
    } catch (e) {
      // One value that no configured key opens must not keep the others from moving.
      console.error('[seal] cannot re-seal a school client secret', r.school_id, e instanceof Error ? e.message : 'unknown');
    }
  }
  if (statements.length === 0) return 0;
  await env.UNIAUTH_DB.batch(statements);
  return statements.length;
}
