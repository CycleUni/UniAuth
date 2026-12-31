/**
 * Sign in with the school's account (docs/00-concept.md §5.2, ported from UniCou §22.20): OAuth 2.0 authorization code + PKCE
 * against the school's provider, OpenID Connect when it has one. The flow (state, nonce, PKCE verifier) is bound to the browser
 * that started it by a cookie and can be consumed once. The person is read from a verified ID token and/or the userinfo
 * endpoint; an existing account is matched by e-mail only for the school's own mailbox domains (`school_domains`). The school's
 * servers are not ours: their redirects are not followed and their answers are bounded. A test sign-in (an administrator's) goes the
 * same way up to reading the person, and changes nothing. A link (a signed-in person's, from the account page) goes that way too and
 * only adds the identity to that account. The settings themselves: services/sso-settings.ts.
 */
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import * as z from 'zod';
import {
  createDb,
  firstRow,
  outer,
  runBatch,
  schoolDomains,
  schools,
  schoolSso,
  schoolSsoDrafts,
  type Statement,
  userIdentities,
  users,
} from '../db';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { flag, isSafeEndpoint, readSchoolJson, schoolFetch, UnsafeAnswer, verifyIdToken } from '../lib/oidc';
import { nameColumns } from '../lib/names';
import { s256 } from '../lib/pkce';
import { passwordSettings, type PasswordSettings } from '../lib/school-password-settings';
import { isCurrentSeal, seal, unseal } from '../lib/seal';
import { MINUTE, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { resolveUnclaimedMailLang } from '../mail/locales';
import type { MailLang } from '../mail/types';
import { confirmationLimits, sendSchoolConfirmation } from './accounts';
import { audit } from './audit';
import { keyLimit, windowCap } from './limits';
import { notifyIdentityLinked } from './notices';
import { addIdentity, identityOwner, requireLinkableUser, requireRecent } from './profile';
import { completeSignIn } from './signin';
import { productOfReturn } from './signin-product';
import { accountAt, checkAtSchool } from './school-password';
import { schoolDisplayName } from './school-verification';
import { takenByAnother } from './merge';
import { refuseStaffAutoLink, staffFacts } from './staff';
import { readSession, type AuthSession, type SchoolClaims } from './sessions';
import { claimUnverifiedAccount, findById, findLiveByEmail, refreshFromProvider, userColumns, type UserRow } from './users';

const FLOW_TTL = 10 * MINUTE;
const PROVIDER_TIMEOUT_MS = 8000;
export const CALLBACK_PATH = '/account/api/sso/callback';

export const claimMap = z.object({
  subject: z.string().min(1).max(60).default('sub'),
  email: z.string().min(1).max(60).default('email'),
  name: z.string().min(1).max(60).default('name'),
  /** The two name fields of the account; a school that sends neither leaves them empty. */
  given_name: z.string().min(1).max(60).default('given_name'),
  family_name: z.string().min(1).max(60).default('family_name'),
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
  /** 'redirect': the school's own sign-in page. 'password': our form, checked at the school as `password` says. */
  way: 'redirect' | 'password';
  password: PasswordSettings | null;
}

export type SsoRow = typeof schoolSso.$inferSelect;

export const toConfig = (r: SsoRow): SsoConfig => ({
  schoolId: r.schoolId,
  enabled: r.enabled === 1,
  buttonLabel: r.buttonLabel,
  issuer: r.issuer,
  authorizationEndpoint: r.authorizationEndpoint,
  tokenEndpoint: r.tokenEndpoint,
  userinfoEndpoint: r.userinfoEndpoint,
  jwksUri: r.jwksUri,
  clientId: r.clientId,
  hasSecret: r.clientSecretSealed !== null,
  scopes: r.scopes,
  claims: claimMap.parse(JSON.parse(r.claimsJson)),
  emailDomains: JSON.parse(r.emailDomainsJson) as string[],
  way: r.way,
  password: r.passwordJson ? passwordSettings.parse(JSON.parse(r.passwordJson)) : null,
});

/** Equal to one of `allowed`, or under one of them on a dot boundary. */
export const domainWithin = (domain: string, allowed: readonly string[]): boolean =>
  allowed.some((a) => domain === a || domain.endsWith(`.${a}`));

/** The mailbox domains the school has now, space-separated, as a column of its `schools` row. */
export const schoolDomainList = sql<
  string | null
>`(SELECT string_agg(d.domain, ' ') FROM school_domains d WHERE d.school_id = ${outer(schools.id)})`;

/** The mailbox domains a school's sign-in vouches for: the approved ones that are still the school's own. */
export const vouchedDomains = (approved: readonly string[], owned: readonly string[]) => approved.filter((d) => domainWithin(d, owned));

/** The school's state, its sign-in row and the domains it has now, in one statement. Undefined: no such school. */
async function loadSchool(env: Env, schoolId: string) {
  const row = await createDb(env.UNIAUTH_DB)
    .select({
      is_active: schools.isActive,
      name: schools.name,
      translations: schools.translations,
      domains: schoolDomainList,
      sso: schoolSso,
    })
    .from(schools)
    .leftJoin(schoolSso, eq(schoolSso.schoolId, schools.id))
    .where(eq(schools.id, schoolId))
    .then(firstRow);
  return row && { ...row, domains: row.domains?.split(' ') ?? [] };
}

/** What a sign-in runs with: live settings, or for a test the draft when there is one. */
export interface Settings {
  config: SsoConfig;
  secret: string | null;
  /** The school's name, for mail to somebody it vouches for. */
  school: { name: string; translations: Record<string, { name?: string }> };
}

export const settingsOf = async (
  env: Env,
  school: { name: string; translations: string; domains: string[] },
  config: SsoConfig,
  sealed: string | null,
): Promise<Settings> => ({
  // Checked again here: a domain saved before the rule, or taken from the school since, stops linking accounts at once.
  config: { ...config, emailDomains: vouchedDomains(config.emailDomains, school.domains) },
  secret: sealed ? await unseal(env, sealed) : null,
  school: { name: school.name, translations: JSON.parse(school.translations) as Settings['school']['translations'] },
});

async function loadEnabled(env: Env, schoolId: string): Promise<Settings> {
  const school = await loadSchool(env, schoolId);
  const row = school?.sso;
  // Only the redirect way has a page to send people to.
  if (!row || row.enabled !== 1 || row.way !== 'redirect' || school.is_active !== 1) throw new AppError('auth.errSchoolSsoUnavailable');
  return settingsOf(env, school, toConfig(row), row.clientSecretSealed);
}

/** The trust fields of a draft as stored; `keepSecret`: it has no secret of its own and uses the approved one. */
export interface DraftSettings extends Pick<
  SsoConfig,
  | 'issuer'
  | 'authorizationEndpoint'
  | 'tokenEndpoint'
  | 'userinfoEndpoint'
  | 'jwksUri'
  | 'scopes'
  | 'claims'
  | 'emailDomains'
  | 'clientId'
  | 'way'
  | 'password'
> {
  keepSecret: boolean;
}

const originOf = (url: string) => (URL.canParse(url) ? new URL(url).origin : '');

/** Where the stored secret is sent, and so the only place it was entered for; null: these settings send none. */
export function secretHome({ way, password, tokenEndpoint }: Pick<SsoConfig, 'way' | 'password' | 'tokenEndpoint'>): string | null {
  if (way === 'password' && password?.kind === 'http') return password.auth === 'none' ? null : `http ${originOf(password.url)}`;
  if (way === 'password' && password?.kind === 'ldap') return password.bind === 'service' ? `ldap ${password.host}:${password.port}` : null;
  return `token ${originOf(tokenEndpoint)}`;
}

/** The settings of a stored draft; one saved before there were two ways is the redirect way's. */
export const parseDraft = (json: string) => ({ way: 'redirect', password: null, ...(JSON.parse(json) as object) }) as DraftSettings;

/** The secret a draft goes with: its own, or the approved one while it still goes where that one was entered for. */
export function draftSecret(draft: DraftSettings, sealed: string | null, live: SsoRow | null): string | null {
  if (!draft.keepSecret) return sealed;
  return live && secretHome(toConfig(live)) === secretHome(draft) ? live.clientSecretSealed : null;
}

/** For a test sign-in: the draft, else the live settings, enabled or not. `stamp` changes with either of them. */
async function loadForTest(env: Env, schoolId: string): Promise<Settings & { stamp: string; draft: boolean }> {
  const row = await createDb(env.UNIAUTH_DB)
    .select({
      name: schools.name,
      translations: schools.translations,
      domains: schoolDomainList,
      sso: schoolSso,
      draft: schoolSsoDrafts,
    })
    .from(schools)
    .leftJoin(schoolSso, eq(schoolSso.schoolId, schools.id))
    .leftJoin(schoolSsoDrafts, eq(schoolSsoDrafts.schoolId, schools.id))
    .where(eq(schools.id, schoolId))
    .then(firstRow);
  if (!row || (!row.sso && !row.draft)) throw new AppError('common.errNotFound');
  const school = { name: row.name, translations: row.translations, domains: row.domains?.split(' ') ?? [] };
  const stamp = `${row.sso?.updatedAt ?? 0}:${row.draft?.version ?? 0}`;
  let settings: Settings;
  if (row.draft) {
    const { keepSecret, ...trust } = parseDraft(row.draft.settingsJson);
    const config: SsoConfig = { ...trust, schoolId, enabled: false, buttonLabel: null, hasSecret: false };
    const sealed = draftSecret({ ...trust, keepSecret }, row.draft.clientSecretSealed, row.sso);
    settings = await settingsOf(env, school, config, sealed);
  } else {
    const sso = row.sso as SsoRow;
    settings = await settingsOf(env, school, toConfig(sso), sso.clientSecretSealed);
  }
  return { ...settings, stamp, draft: row.draft !== null };
}

export function ssoSchoolsStatement(env: Env) {
  return createDb(env.UNIAUTH_DB)
    .select({
      id: schools.id,
      name: schools.name,
      translations: schools.translations,
      region_code: schools.regionCode,
      button_label: schoolSso.buttonLabel,
      way: schoolSso.way,
      email_domains: schoolSso.emailDomainsJson,
      owned_domains: schoolDomainList,
    })
    .from(schoolSso)
    .innerJoin(schools, eq(schools.id, schoolSso.schoolId))
    .where(and(eq(schoolSso.enabled, 1), eq(schools.isActive, 1)))
    .orderBy(schools.regionCode, schools.code);
}

/**
 * Schools whose sign-in page we send people to, with the mailbox domains by which the sign-in page finds them. A school checked by
 * password is not listed (its people sign in like anybody else); `password` only says that there is one, for the account page.
 */
export async function listSsoSchools(env: Env) {
  const rows = await ssoSchoolsStatement(env);
  const schoolsListed = rows
    .filter((r) => r.way === 'redirect')
    .map((r) => ({
      id: r.id,
      name: r.name,
      regionCode: r.region_code,
      translations: JSON.parse(r.translations) as Record<string, Record<string, string>>,
      buttonLabel: r.button_label,
      domains: vouchedDomains(JSON.parse(r.email_domains) as string[], r.owned_domains?.split(' ') ?? []),
    }));
  return rows.some((r) => r.way === 'password') ? { schools: schoolsListed, password: true as const } : { schools: schoolsListed };
}

// ── start / callback ──

interface Flow {
  schoolId: string;
  nonce: string;
  verifier: string;
  bindingHash: string;
  returnTo: string;
  /** The language of the page that started the sign-in; stored when this sign-in creates or claims the account. */
  locale?: MailLang;
  /** A test sign-in: who started it, where its result goes, and the settings it began with. */
  test?: { id: string; userId: string; stamp: string };
  /** A link from the account page: the account that gets the identity. Such a flow signs nobody in. */
  link?: { userId: string };
}

const flowStub = async (env: Env, state: string) =>
  env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(`sso:${await sha256Hex(state)}`));

/** A path inside the account pages to land on afterwards; anything else becomes the account home. */
export function safeReturnTo(raw: string | undefined): string {
  if (raw === undefined || !raw.startsWith('/account') || raw.startsWith('//') || raw.includes('\\') || raw.includes('\n'))
    return '/account';
  return raw.slice(0, 500);
}

/** Keep the flow and build the address at the school; `binding` is the cookie that ties the answer to this browser. */
async function beginFlow(
  env: Env,
  config: SsoConfig,
  extra: Pick<Flow, 'returnTo' | 'locale' | 'test' | 'link'>,
  hint?: string,
): Promise<{ location: string; binding: string }> {
  const state = randomToken();
  const nonce = randomToken(16);
  const verifier = randomToken(32);
  const binding = randomToken();
  const flow: Flow = { schoolId: config.schoolId, nonce, verifier, bindingHash: await sha256Hex(binding), ...extra };
  await (await flowStub(env, state)).put(JSON.stringify(flow), FLOW_TTL);
  const u = new URL(config.authorizationEndpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', config.clientId);
  u.searchParams.set('redirect_uri', env.SITE_ORIGIN + CALLBACK_PATH);
  u.searchParams.set('scope', config.scopes);
  u.searchParams.set('state', state);
  if (config.scopes.split(/\s+/).includes('openid')) {
    u.searchParams.set('nonce', nonce);
    // A shared computer may still be signed in at the school as somebody else: ask who it is before that is linked for good.
    if (extra.link) u.searchParams.set('prompt', 'login');
    // Only an address of this school's own domains goes to its server; it is neither kept nor logged.
    const address = hint === undefined ? '' : normalizeEmail(hint);
    if (config.emailDomains.includes(address.slice(address.lastIndexOf('@') + 1)) && address.indexOf('@') > 0)
      u.searchParams.set('login_hint', address);
  }
  u.searchParams.set('code_challenge', await s256(verifier));
  u.searchParams.set('code_challenge_method', 'S256');
  return { location: u.toString(), binding };
}

export async function startSchoolSignIn(
  env: Env,
  input: { schoolId: string; returnTo?: string | undefined; locale?: MailLang | undefined; hint?: string | undefined },
): Promise<{ location: string; binding: string }> {
  const config = await startConfig(env, input.schoolId);
  const extra = { returnTo: safeReturnTo(input.returnTo), ...(input.locale ? { locale: input.locale } : {}) };
  return beginFlow(env, config, extra, input.hint);
}

/** The enabled settings a sign-in may start with. */
async function startConfig(env: Env, schoolId: string): Promise<SsoConfig> {
  const { config } = await loadEnabled(env, schoolId);
  // Only the browser opens this one, but a row from before the rule must not send it anywhere.
  if (!isSafeEndpoint(config.authorizationEndpoint, env.SITE_ORIGIN)) throw failed();
  return config;
}

/** The signed-in person adds their school account: the same rules as linking Google (services/profile.ts `linkProvider`). */
export async function startSchoolLink(
  env: Env,
  session: AuthSession,
  input: { schoolId: string; hint?: string | undefined },
): Promise<{ location: string; binding: string }> {
  requireRecent(session);
  const user = await requireLinkableUser(env, session.userId);
  const have = await createDb(env.UNIAUTH_DB)
    .select({ x: sql`1` })
    .from(userIdentities)
    .where(and(eq(userIdentities.userId, user.id), eq(userIdentities.provider, 'sso')))
    .then(firstRow);
  if (have) throw new AppError('common.errConflict', { provider: 'already_linked' });
  const config = await startConfig(env, input.schoolId);
  return beginFlow(env, config, { returnTo: '/account', link: { userId: user.id } }, input.hint);
}

export async function startSchoolTest(
  env: Env,
  schoolId: string,
  userId: string,
): Promise<{ location: string; binding: string; testId: string }> {
  const { config, stamp, draft } = await loadForTest(env, schoolId);
  if (config.way !== 'redirect') throw new AppError('common.errValidation', { way: 'needs an account and password' });
  if (!isSafeEndpoint(config.authorizationEndpoint, env.SITE_ORIGIN))
    throw new AppError('common.errValidation', { authorizationEndpoint: 'not allowed' });
  const testId = randomToken(16);
  const started = await beginFlow(env, config, { returnTo: '/account', test: { id: testId, userId, stamp } });
  await audit(env, { actorId: userId, actorKind: 'admin', action: 'admin.school_sso_tested', schoolId, detail: { schoolId, draft } });
  return { ...started, testId };
}

const failed = (status?: number) => new AppError(status === 503 ? 'common.errUnavailable' : 'auth.errSchoolSsoFailed');

async function post(env: Env, endpoint: string, body: URLSearchParams): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await schoolFetch(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      },
      env.SITE_ORIGIN,
    );
  } catch (e) {
    throw failed(e instanceof UnsafeAnswer ? undefined : 503);
  }
  if (!res.ok) throw failed();
  try {
    return await readSchoolJson<Record<string, unknown>>(res);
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

/**
 * Who signed in: the verified ID token's claims merged with the userinfo answer. An ID token is never trusted unverified.
 * `nonce` undefined: `grant_type=password`, which has no authorization request to carry one.
 */
export async function readPerson(
  env: Env,
  config: SsoConfig,
  tokens: Record<string, unknown>,
  nonce: string | undefined,
): Promise<Record<string, unknown>> {
  let person: Record<string, unknown> = {};
  let verified = false;
  if (typeof tokens.id_token === 'string' && config.jwksUri && config.issuer) {
    try {
      person = await verifyIdToken(tokens.id_token, {
        certsUrl: config.jwksUri,
        issuers: [config.issuer],
        audiences: [config.clientId],
        fromSchool: env.SITE_ORIGIN,
      });
    } catch (e) {
      throw e instanceof AppError && e.code === 'common.errUnavailable' ? e : failed();
    }
    if (nonce !== undefined && person.nonce !== nonce) throw failed();
    verified = true;
  }
  if (config.userinfoEndpoint && typeof tokens.access_token === 'string') {
    let info: Record<string, unknown>;
    try {
      const res = await schoolFetch(
        config.userinfoEndpoint,
        {
          headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        },
        env.SITE_ORIGIN,
      );
      if (!res.ok) throw new Error(`userinfo HTTP ${res.status}`);
      info = await readSchoolJson<Record<string, unknown>>(res);
    } catch (e) {
      throw failed(e instanceof UnsafeAnswer ? undefined : 503);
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
  /** The whole name, used only when the school sends neither part (`nameColumns`); null when it sent none. */
  displayName: string | null;
  fallbackName: string;
  givenName: string | null;
  familyName: string | null;
  /** Not read from schools: an avatar already there stays. */
  avatarUrl: null;
  linkByEmail: boolean;
  /** Somebody checked that the person reads this mailbox: the school (its own domain, or it says `email_verified`). */
  emailProven: boolean;
  school: SchoolClaims;
  /** The account name a password was checked with, kept with the identity. */
  account?: string | undefined;
}

/**
 * What a person typed stands in for what a password way's school did not say; what the school does say always wins. The typed
 * address counts because its domain is one the school's settings vouch for, else nobody's password would have been sent there.
 */
interface Typed {
  email: string;
  /** `http` and `ldap` answers need not name anybody: then it is the account the password belongs to. */
  subject?: string | undefined;
}

const typedOf = (config: SsoConfig, email: string, account: string): Typed => ({
  email,
  ...(config.password?.kind === 'oauth' ? {} : { subject: account }),
});

function profileOf(config: SsoConfig, person: Record<string, unknown>, typed?: Typed, account?: string): SchoolProfile {
  const { claims } = config;
  const sub = asText(claimAt(person, claims.subject)) ?? typed?.subject;
  const rawEmail = asText(claimAt(person, claims.email)) ?? typed?.email;
  if (!sub || !rawEmail?.includes('@')) throw new AppError('auth.errSchoolSsoNoEmail');
  const email = normalizeEmail(rawEmail);
  const linkByEmail = config.emailDomains.includes(email.slice(email.lastIndexOf('@') + 1));
  return {
    subject: `${config.schoolId}:${sub}`.slice(0, 255),
    email,
    displayName: asText(claimAt(person, claims.name))?.replace(/\s+/g, ' ') ?? null,
    fallbackName: email.split('@')[0] || 'User',
    givenName: asText(claimAt(person, claims.given_name)),
    familyName: asText(claimAt(person, claims.family_name)),
    avatarUrl: null,
    linkByEmail,
    // `email_verified` speaks of the standard `email` claim only, not of another field the school's mapping reads.
    emailProven: linkByEmail || (claims.email === 'email' && flag(person.email_verified)),
    school: {
      schoolId: config.schoolId,
      affiliation: claims.affiliation ? (asText(claimAt(person, claims.affiliation))?.slice(0, 40) ?? undefined) : undefined,
    },
    account,
  };
}

/** Where an unconfirmed account's mail goes from: the school asking, and the person's address and page language. */
interface Asking {
  school: Settings['school'];
  locale?: MailLang | undefined;
  ip?: string | undefined;
}

/** Mail the confirmation and end the sign-in with "confirm your address": no session for a mailbox nobody has proven. */
async function askToConfirm(
  env: Env,
  user: { id: string; email: string; displayName: string; locale?: string | undefined },
  p: SchoolProfile,
  asking: Asking,
): Promise<never> {
  const lang = resolveUnclaimedMailLang({ locale: asking.locale }, user.locale);
  await sendSchoolConfirmation(env, user, {
    lang,
    schoolName: schoolDisplayName(asking.school, lang),
    payload: {
      displayName: user.displayName,
      ...(p.givenName ? { givenName: p.givenName } : {}),
      ...(p.familyName ? { familyName: p.familyName } : {}),
      sso: p.subject,
    },
  });
  throw new AppError('auth.errEmailUnverified');
}

/** The account for this school identity: the one already linked, else the same-domain e-mail's account, else a new one. */
async function resolveAccount(env: Env, p: SchoolProfile, asking: Asking): Promise<{ user: UserRow; created: boolean }> {
  const { locale } = asking;
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const i = userIdentities;
  const ssoSubject = and(eq(i.provider, 'sso'), eq(i.subject, p.subject));
  const owner = await db.select({ user_id: i.userId }).from(i).where(ssoSubject).then(firstRow);
  if (owner) {
    const user = await findById(env, owner.user_id);
    if (!user || user.deleted_at !== null) throw failed();
    if (user.email_verified_at === null) {
      if (user.is_active !== 1) throw failed();
      await confirmationLimits(env, user.email, asking.ip);
      return askToConfirm(env, { id: user.id, email: user.email, displayName: user.display_name, locale: user.locale }, p, asking);
    }
    await db
      .update(userIdentities)
      .set({ lastUsedAt: at, ...(p.account ? { schoolAccount: p.account } : {}) })
      .where(ssoSubject);
    // Accounts made before the name parts were read get them now; a value already there stays.
    return { user: await refreshFromProvider(env, user, p), created: false };
  }
  const existing = await findLiveByEmail(env, p.email);
  if (existing) {
    // An address outside the school's own domains proves nothing about who owns the account here.
    if (!p.linkByEmail) throw failed();
    const other =
      existing.email_verified_at === null
        ? undefined // identities of a never-confirmed account are the pre-registrant's; they are removed below
        : await db
            .select({ x: sql`1` })
            .from(i)
            .where(and(eq(i.userId, existing.id), eq(i.provider, 'sso')))
            .then(firstRow);
    if (other) throw new AppError('auth.errIdentityTaken');
    // A matching address never opens an account that asks for a passkey: sign in with it first. Nothing is linked here.
    if (existing.passkey_required === 1) throw new AppError('auth.errSecondFactorRequired');
    await refuseStaffAutoLink(env, existing.id);
    // The school vouches for the mailbox: whatever the pre-registrant attached (password, identities, passkeys) goes.
    if (existing.email_verified_at === null) await claimUnverifiedAccount(env, existing.id, { hash: null }, locale, p);
    await link(env, existing.id, p);
    // The linked notice below reads the fresh row, so a just-claimed account is told in the language it was claimed in.
    await audit(env, {
      actorId: existing.id,
      actorKind: 'user',
      action: 'identity.link',
      detail: { provider: 'sso', schoolId: p.school.schoolId },
    });
    const linked = await refreshFromProvider(env, (await findById(env, existing.id)) as UserRow, p);
    await notifyIdentityLinked(env, linked, { schoolId: p.school.schoolId });
    return { user: linked, created: false };
  }
  // An address the person merely typed into their school profile must not make an account: it would take it from its owner.
  if (!p.emailProven) throw failed();
  // The school's word confirms an address of its own domains. Another one (`email_verified`) UniAuth confirms itself, by mail.
  const confirmed = p.linkByEmail;
  if (!confirmed) await confirmationLimits(env, p.email, asking.ip);
  const id = uuidv7();
  const names = nameColumns(p);
  const displayName = names.displayName ?? p.fallbackName.slice(0, 50);
  await db.insert(users).values({
    id,
    email: p.email,
    emailVerifiedAt: confirmed ? at : null,
    ...names,
    displayName,
    // The language of the page that started the sign-in; the column default only when no page named one.
    ...(locale ? { locale } : {}),
    activatedAt: confirmed ? at : null,
    createdAt: at,
    updatedAt: at,
  });
  await link(env, id, p, confirmed);
  await audit(env, {
    actorId: id,
    actorKind: 'user',
    action: 'account.register',
    detail: { provider: 'sso', schoolId: p.school.schoolId },
  });
  if (!confirmed) return askToConfirm(env, { id, email: p.email, displayName, ...(locale ? { locale } : {}) }, p, asking);
  return { user: (await findById(env, id)) as UserRow, created: true };
}

/**
 * `verified` 0: nobody has proven the address. On an account nobody has confirmed, such an identity does not keep it from the
 * cleanup (services/invites.ts).
 */
const link = (env: Env, userId: string, p: SchoolProfile, verified = true) =>
  createDb(env.UNIAUTH_DB)
    .insert(userIdentities)
    .values({
      provider: 'sso',
      subject: p.subject,
      userId,
      schoolId: p.school.schoolId,
      email: p.email,
      emailVerified: verified ? 1 : 0,
      createdAt: now(),
      lastUsedAt: now(),
      schoolAccount: p.account ?? null,
    });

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
    /** Accept-Language of the callback, used only when the starting page named no language. */
    locale?: MailLang | undefined;
    /** The browser's UniAuth session cookie: read for a test sign-in and a link only. */
    sid?: string | undefined;
  },
): Promise<SsoResult | { test: string } | { link: string; mergeToken?: string }> {
  if (!input.state) throw failed();
  const raw = await (await flowStub(env, input.state)).take(); // once: a replayed or expired state finds nothing
  if (!raw) throw failed();
  const flow = JSON.parse(raw) as Flow;
  // Started in another browser: someone else's authorisation must not sign this browser in (login CSRF).
  if (!input.binding || (await sha256Hex(input.binding)) !== flow.bindingHash) throw failed();
  if (flow.test) return { test: await finishTest(env, flow, flow.test, input) };
  if (flow.link) return finishLink(env, flow, flow.link.userId, input);
  if (input.error || !input.code) throw failed();

  const settings = await loadEnabled(env, flow.schoolId);
  const { config } = settings;
  const tokens = await exchange(env, settings, input.code, flow.verifier);
  const profile = profileOf(config, await readPerson(env, config, tokens, flow.nonce));
  const locale = flow.locale ?? input.locale;
  const { user } = await resolveAccount(env, profile, { school: settings.school, locale, ip: input.ip });
  await completeSignIn(env, user, 'sso', { ip: input.ip, clientId: productOfReturn(flow.returnTo), deferSecondFactor: true });
  return { user, returnTo: flow.returnTo, school: profile.school, needsSecondFactor: user.passkey_required === 1 };
}

function exchange(env: Env, { config, secret }: Settings, code: string, verifier: string) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: env.SITE_ORIGIN + CALLBACK_PATH,
    code_verifier: verifier,
    client_id: config.clientId,
  });
  if (secret) body.set('client_secret', secret); // client_secret_post
  return post(env, config.tokenEndpoint, body);
}

// ── by the school's password, in our own form (docs/18-school-password.md) ──

/** A school whose passwords are checked for the addresses of the typed domain. */
export interface PasswordSchool {
  config: SsoConfig;
  secret: () => Promise<string | null>;
  school: Settings['school'];
}

function passwordSchool(env: Env, row: { name: string; translations: string; domains: readonly string[]; sso: SsoRow }): PasswordSchool {
  const config = toConfig(row.sso);
  const sealed = row.sso.clientSecretSealed;
  return {
    config: { ...config, emailDomains: vouchedDomains(config.emailDomains, row.domains) },
    secret: async () => (sealed ? unseal(env, sealed) : null),
    school: { name: row.name, translations: JSON.parse(row.translations) as Settings['school']['translations'] },
  };
}

const passwordWay = and(eq(schoolSso.enabled, 1), eq(schoolSso.way, 'password'));

/**
 * The account of a typed address, with its staff facts, and the school that checks passwords for its domain: ONE statement, the
 * same whether there is an account or not. The school is found by the domain alone, exactly, and only a domain the approved
 * settings name is one a password is sent for.
 */
export async function readPasswordAccount(env: Env, email: string) {
  const domain = email.slice(email.lastIndexOf('@') + 1);
  const row = await createDb(env.UNIAUTH_DB)
    .select({
      ...userColumns,
      staff: staffFacts,
      school_name: schools.name,
      school_translations: schools.translations,
      school_domains: schoolDomainList,
      school_sso: schoolSso,
    })
    .from(sql`(SELECT 1) AS one`)
    .leftJoin(users, and(eq(users.email, email), isNull(users.deletedAt)))
    .leftJoin(schoolDomains, eq(schoolDomains.domain, domain))
    .leftJoin(schools, and(eq(schools.id, schoolDomains.schoolId), eq(schools.isActive, 1)))
    .leftJoin(schoolSso, and(eq(schoolSso.schoolId, schools.id), passwordWay))
    .then(firstRow);
  const { school_name, school_translations, school_domains, school_sso, ...user } = row as NonNullable<typeof row>;
  const school =
    school_sso && school_name !== null && school_translations !== null
      ? passwordSchool(env, {
          name: school_name,
          translations: school_translations,
          domains: school_domains?.split(' ') ?? [],
          sso: school_sso,
        })
      : undefined;
  return {
    user: user.id === null ? undefined : (user as unknown as UserRow & { staff: Record<keyof typeof staffFacts, number> }),
    school: school?.config.emailDomains.includes(domain) ? school : undefined,
  };
}

/** Whether passwords for this address's domain are a school's: says nothing about the address itself. */
export const passwordSchoolFor = async (env: Env, email: string) => (await readPasswordAccount(env, email)).school;

/**
 * Ask the school about a typed address and password; right: the account, by the same rules as the redirect sign-in. Null: the
 * school says the password is wrong. No session is made here.
 */
export async function signInAtSchool(
  env: Env,
  { config, secret, school }: PasswordSchool,
  input: { email: string; password: string; ip?: string | undefined; locale?: MailLang | undefined },
): Promise<{ user: UserRow; school: SchoolClaims } | null> {
  const account = accountAt(config, input.email);
  const answer = await checkAtSchool(env, config, secret, account, input.password);
  if (answer.is === 'wrong') return null;
  const profile = profileOf(config, answer.person, typedOf(config, input.email, account), account);
  const { user } = await resolveAccount(env, profile, { school, locale: input.locale, ip: input.ip });
  return { user, school: profile.school };
}

/** The signed-in person adds their school account by its password: as `finishLink`, without leaving the page. */
export async function linkSchoolByPassword(env: Env, session: AuthSession, input: { address: string; password: string }): Promise<void> {
  requireRecent(session);
  const user = await requireLinkableUser(env, session.userId);
  await keyLimit(env, `school-link:${user.id}`);
  const email = normalizeEmail(input.address);
  const found = await passwordSchoolFor(env, email);
  if (!found) throw new AppError('auth.errSchoolSsoUnavailable');
  const { config, secret } = found;
  const account = accountAt(config, email);
  const answer = await checkAtSchool(env, config, secret, account, input.password);
  if (answer.is === 'wrong') throw new AppError('auth.errInvalidCredentials');
  const p = profileOf(config, answer.person, typedOf(config, email, account), account);
  const owner = await identityOwner(env, 'sso', p.subject);
  if (owner && owner.user_id !== user.id) throw await takenByAnother(env, user.id, owner.user_id, 'sso');
  if (owner) return;
  const identity = { provider: 'sso', subject: p.subject, schoolId: p.school.schoolId, email: p.email } as const;
  await addIdentity(env, user, { ...identity, emailVerified: p.emailProven, schoolAccount: account }, p);
}

/**
 * "Confirm it's you" by the school's password, for a person with no password here: asked of the school of their linked school
 * account, and right only when the school names that same account. False: no such school account, or a wrong password.
 */
export async function proveAtSchool(env: Env, userId: string, password: string): Promise<boolean> {
  const i = userIdentities;
  const row = await createDb(env.UNIAUTH_DB)
    .select({
      subject: i.subject,
      email: i.email,
      account: i.schoolAccount,
      name: schools.name,
      translations: schools.translations,
      domains: schoolDomainList,
      sso: schoolSso,
    })
    .from(i)
    .innerJoin(schools, and(eq(schools.id, i.schoolId), eq(schools.isActive, 1)))
    .innerJoin(schoolSso, and(eq(schoolSso.schoolId, schools.id), passwordWay))
    .where(and(eq(i.userId, userId), eq(i.provider, 'sso')))
    .then(firstRow);
  if (!row?.email) return false;
  const { config, secret } = passwordSchool(env, { ...row, domains: row.domains?.split(' ') ?? [] });
  const account = row.account ?? accountAt(config, row.email);
  const answer = await checkAtSchool(env, config, secret, account, password);
  if (answer.is === 'wrong') return false;
  return profileOf(config, answer.person, typedOf(config, row.email, account)).subject === row.subject;
}

/** A test of a password way: the administrator's own account and password, used once and kept nowhere. Changes nothing. */
export async function testSchoolPassword(
  env: Env,
  schoolId: string,
  userId: string,
  input: { account: string; password: string },
): Promise<SsoTestResult> {
  const { config, secret, draft } = await loadForTest(env, schoolId);
  if (config.way !== 'password') throw new AppError('common.errValidation', { way: 'not a password way' });
  await windowCap(env, `sso-test:${userId}`, PASSWORD_TESTS_PER_HOUR, 3600);
  await audit(env, { actorId: userId, actorKind: 'admin', action: 'admin.school_sso_tested', schoolId, detail: { schoolId, draft } });
  const account = accountAt(config, input.account);
  const email = input.account.includes('@') ? normalizeEmail(input.account) : `${account}@${config.emailDomains[0] ?? ''}`;
  const typed = typedOf(config, email, account);
  const result: SsoTestResult = { claims: {}, mapped: null, problem: null };
  const ask = (password: string) => checkAtSchool(env, config, () => Promise.resolve(secret), account, password);
  try {
    const answer = await ask(input.password);
    if (answer.is === 'wrong') throw new AppError('auth.errInvalidCredentials');
    // A school that sends the password or our secret back does not get them shown.
    const person = scrubbed(answer.person, [input.password, ...(secret ? [secret] : [])]);
    result.mapped = mappedOf(config, person, typed);
    result.claims = shownClaims(person, TEST_MAX_BYTES - 100 - bytes(result.mapped));
    if (!profileOf(config, person, typed).emailProven) throw failed();
    // Settings that take any answer for "right" would open every account: a password nobody has must be refused.
    if ((await ask(randomToken())).is === 'right') result.problem = 'anyPassword';
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    result.problem = e.code;
  }
  return result;
}

/** `value` without any text that holds one of `hidden`. */
function scrubbed(value: Record<string, unknown>, hidden: string[]): Record<string, unknown> {
  const clean = (v: unknown): unknown => {
    if (typeof v === 'string') return hidden.some((h) => v.includes(h)) ? undefined : v;
    if (Array.isArray(v)) return v.map(clean);
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
    return v;
  };
  return clean(value) as Record<string, unknown>;
}

// ── link from the account page ──

/**
 * The callback of a link: no account is looked up by address, made or claimed, and no session is made or changed. The address
 * the school gives only goes with the identity, so it need not match the account's or be in the school's domains. Answers what
 * the account page shows: `linked`, `cancelled`, `merge` (the school account is another account's: the token for folding it in
 * comes beside it) or an error code.
 */
async function finishLink(
  env: Env,
  flow: Flow,
  userId: string,
  input: { code?: string | undefined; error?: string | undefined; sid?: string | undefined },
): Promise<{ link: string; mergeToken?: string }> {
  try {
    // Still the person who started it, signed in in this browser.
    if ((await readSession(env, input.sid))?.userId !== userId) throw failed();
    if (input.error === 'access_denied') return { link: 'cancelled' };
    if (input.error || !input.code) throw failed();
    const user = await requireLinkableUser(env, userId);
    const settings = await loadEnabled(env, flow.schoolId);
    const { config } = settings;
    const person = await readPerson(env, config, await exchange(env, settings, input.code, flow.verifier), flow.nonce);
    const p = profileOf(config, person);
    let owner = await identityOwner(env, 'sso', p.subject);
    if (!owner) {
      const identity = { provider: 'sso', subject: p.subject, schoolId: p.school.schoolId, email: p.email } as const;
      try {
        await addIdentity(env, user, { ...identity, emailVerified: p.emailProven }, p);
      } catch (e) {
        // Another account's answer was written in between: the same as finding it there.
        if (!(e instanceof AppError) || e.code !== 'auth.errIdentityTaken') throw e;
        owner = await identityOwner(env, 'sso', p.subject);
        if (!owner) throw e;
      }
    }
    if (owner && owner.user_id !== user.id) throw await takenByAnother(env, user.id, owner.user_id, 'sso');
    return { link: 'linked' };
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    if (e.status >= 500) console.error('school link failed', e.code);
    const mergeToken = e.extra?.mergeToken;
    return typeof mergeToken === 'string' ? { link: 'merge', mergeToken } : { link: e.code };
  }
}

// ── test sign-in ──

const PASSWORD_TESTS_PER_HOUR = 20;
const TEST_TTL = 10 * MINUTE;
const TEST_MAX_BYTES = 4096;

/** One object per starter, school and test: somebody else's read finds nothing and takes nothing. */
const testStub = async (env: Env, schoolId: string, userId: string, testId: string) =>
  env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(`ssotest:${await sha256Hex(`${schoolId}:${userId}:${testId}`)}`));

export interface SsoTestResult {
  claims: Record<string, string | number | boolean>;
  mapped: { subject: string | null; email: string | null; name: string | null; affiliation: string | null; inDomains: boolean } | null;
  /** The first thing a real sign-in would have stopped at: an error code, or `changed`. */
  problem: string | null;
}

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

/** What the school sent, to show its administrator: plain values only (nested ones under dotted names), no tokens, cut to size. */
function shownClaims(person: Record<string, unknown>, budget: number): SsoTestResult['claims'] {
  const out: [string, string | number | boolean][] = [];
  let left = budget;
  const walk = (obj: Record<string, unknown>, prefix: string, depth: number) => {
    for (const [name, value] of Object.entries(obj)) {
      if (/token|secret|password/i.test(name)) continue;
      const key = (prefix + name).slice(0, 60);
      if (value !== null && typeof value === 'object') {
        if (!Array.isArray(value) && depth < 3) walk(value as Record<string, unknown>, `${key}.`, depth + 1);
        continue;
      }
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
      if (typeof value === 'string' && /^eyJ[\w-]*\.[\w-]*\./.test(value)) continue; // a JWT under another name
      const shown = typeof value === 'string' ? value.slice(0, 200) : value;
      const size = bytes(key) + bytes(shown) + 2;
      if (size > left) continue;
      left -= size;
      out.push([key, shown]);
    }
  };
  walk(person, '', 0);
  return Object.fromEntries(out);
}

function mappedOf(config: SsoConfig, person: Record<string, unknown>, typed?: Typed): NonNullable<SsoTestResult['mapped']> {
  const at = (name: string | undefined, max: number) => (name ? (asText(claimAt(person, name))?.slice(0, max) ?? null) : null);
  const email = at(config.claims.email, 254)?.toLowerCase() ?? typed?.email ?? null;
  return {
    subject: at(config.claims.subject, 100) ?? typed?.subject ?? null,
    email,
    name: at(config.claims.name, 100),
    affiliation: at(config.claims.affiliation, 40),
    inDomains: email !== null && config.emailDomains.includes(email.slice(email.lastIndexOf('@') + 1)),
  };
}

/** The callback of a test: exchange and read as for real, then only keep what was seen. No account, identity, session or mail. */
async function finishTest(
  env: Env,
  flow: Flow,
  test: NonNullable<Flow['test']>,
  input: { code?: string | undefined; error?: string | undefined; sid?: string | undefined },
): Promise<string> {
  // Still the person who started it, signed in in this browser.
  if ((await readSession(env, input.sid))?.userId !== test.userId) throw failed();
  const result: SsoTestResult = { claims: {}, mapped: null, problem: null };
  try {
    const settings = await loadForTest(env, flow.schoolId);
    if (settings.stamp !== test.stamp) result.problem = 'changed';
    else {
      if (input.error || !input.code) throw failed();
      const { config } = settings;
      const person = await readPerson(env, config, await exchange(env, settings, input.code, flow.verifier), flow.nonce);
      result.mapped = mappedOf(config, person);
      result.claims = shownClaims(person, TEST_MAX_BYTES - 100 - bytes(result.mapped));
      if (!profileOf(config, person).emailProven) throw failed();
    }
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    // The settings were removed meanwhile.
    result.problem = e.code === 'common.errNotFound' ? 'changed' : e.code;
  }
  await (await testStub(env, flow.schoolId, test.userId, test.id)).put(JSON.stringify(result), TEST_TTL);
  return `/account/admin/school-sign-in?school=${encodeURIComponent(flow.schoolId)}&test=${encodeURIComponent(test.id)}`;
}

/** Once, and to the person who started it. */
export async function takeSchoolTest(env: Env, schoolId: string, userId: string, testId: string): Promise<SsoTestResult> {
  const raw = await (await testStub(env, schoolId, userId, testId)).take();
  if (!raw) throw new AppError('common.errNotFound');
  return JSON.parse(raw) as SsoTestResult;
}

/**
 * After a SECRET_KEY rotation (or for values sealed in the old `v1` format): open every client secret, live or drafted, that is not
 * under the current key id and seal it again, in one batch. Compare-and-set on the old value, so an administrator's edit in between
 * wins. Daily job.
 */
export async function resealSchoolSecrets(env: Env): Promise<number> {
  const db = createDb(env.UNIAUTH_DB);
  const statements: Statement[] = [];
  for (const table of [schoolSso, schoolSsoDrafts]) {
    const results = await db
      .select({ school_id: table.schoolId, client_secret_sealed: sql<string>`${table.clientSecretSealed}` })
      .from(table)
      .where(isNotNull(table.clientSecretSealed));
    for (const r of results.filter((x) => !isCurrentSeal(env, x.client_secret_sealed))) {
      try {
        const clientSecretSealed = await seal(env, await unseal(env, r.client_secret_sealed));
        statements.push(
          db
            .update(table)
            .set({ clientSecretSealed })
            .where(and(eq(table.schoolId, r.school_id), eq(table.clientSecretSealed, r.client_secret_sealed))),
        );
      } catch (e) {
        // One value that no configured key opens must not keep the others from moving.
        console.error('[seal] cannot re-seal a school client secret', r.school_id, e instanceof Error ? e.message : 'unknown');
      }
    }
  }
  if (statements.length === 0) return 0;
  await runBatch(db, statements);
  return statements.length;
}
