/**
 * A school's sign-in settings (docs/07-admin-roles.md). A platform administrator saves them live. A school's own change of what
 * decides whom to trust (endpoints, client ID, scopes, claims, domains, and a secret that goes with them) waits as a draft until a
 * platform administrator approves the version they were shown; its own fields apply at once. Every write locks the school's row and
 * is conditional on the live row read for it, so a concurrent change is a 409, never lost.
 */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import { createDb, firstRow, rawStatement, runBatch, schools, schoolSso, schoolSsoDrafts, type Statement, users, writtenRows } from '../db';
import type { Env } from '../env';
import { edgePurge, PURGE_SSO } from '../lib/edgeCache';
import { AppError } from '../lib/errors';
import { encodeFilter } from '../lib/ldap';
import { isSafeEndpoint, readSchoolJson, schoolFetch } from '../lib/oidc';
import { isDnPattern, passwordSettings, type PasswordSettings } from '../lib/school-password-settings';
import { seal, unseal } from '../lib/seal';
import { now } from '../lib/time';
import { audit, auditStatement } from './audit';
import { windowCap } from './limits';
import { takesAnyPassword } from './school-password';
import {
  claimMap,
  domainWithin,
  draftSecret,
  parseDraft,
  schoolDomainList,
  secretHome,
  toConfig,
  type DraftSettings,
  type SsoConfig,
  type SsoRow,
} from './sso';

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
  way: z.enum(['redirect', 'password']).default('redirect'),
  password: passwordSettings.nullable().default(null),
  issuer: url.nullable().optional(),
  /** '' for a way that has no use for it; which ones a way needs: `checkTrust`. */
  authorizationEndpoint: url.or(z.literal('')).default(''),
  tokenEndpoint: url.or(z.literal('')).default(''),
  userinfoEndpoint: url.nullable().optional(),
  jwksUri: url.nullable().optional(),
  clientId: z.string().max(300).default(''),
  /** Write-only: left out keeps the stored one, `null` clears it. */
  clientSecret: z.string().min(1).max(500).nullable().optional(),
  scopes: z.string().min(1).max(200).default('openid email profile'),
  claims: claimMap.prefault({}),
  emailDomains: z.array(domain).max(20).default([]),
});
type Input = z.infer<typeof ssoInput>;

const DEFAULT_SCOPES = 'openid email profile';
const TRUST = [
  'way',
  'password',
  'issuer',
  'authorizationEndpoint',
  'tokenEndpoint',
  'userinfoEndpoint',
  'jwksUri',
  'clientId',
  'scopes',
  'claims',
  'emailDomains',
] as const;
type Trust = Omit<DraftSettings, 'keepSecret'>;
const ENDPOINTS = ['authorizationEndpoint', 'tokenEndpoint', 'userinfoEndpoint', 'jwksUri'] as const;

/** The trust fields, with those the chosen way has no use for emptied. */
function trustOf(v: Input | SsoConfig): Trust {
  const password = v.way === 'password' ? v.password : null;
  // The redirect way and `grant_type=password` speak to the school's provider; the others have only their own fields.
  const provider = !password || password.kind === 'oauth';
  return {
    way: v.way,
    password,
    issuer: provider ? (v.issuer ?? null) : null,
    authorizationEndpoint: password ? '' : v.authorizationEndpoint,
    tokenEndpoint: provider ? v.tokenEndpoint : '',
    userinfoEndpoint: provider ? (v.userinfoEndpoint ?? null) : null,
    jwksUri: provider ? (v.jwksUri ?? null) : null,
    clientId: provider ? v.clientId : '',
    scopes: provider ? v.scopes : DEFAULT_SCOPES,
    claims: v.claims,
    emailDomains: v.emailDomains,
  };
}

/** The names of the trust fields that differ; without `before`, of those that are set. The order of domains says nothing. */
function changedFields(before: Trust | null, after: Trust): string[] {
  const text = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...(v as string[])].sort() : v);
  const set = (f: (typeof TRUST)[number]) => after[f] !== null && after[f] !== '' && after[f] !== 'redirect';
  return TRUST.filter((f) => (before ? text(before[f]) !== text(after[f]) : set(f)));
}

const refused = (field: string, why = 'not allowed') => new AppError('common.errValidation', { [field]: why });
const required = (field: string) => refused(field, 'required');

/** A host name as `isSafeEndpoint` allows one, and nothing more (no port, path or user in it). */
const isSafeHost = (host: string, siteOrigin: string) =>
  isSafeEndpoint(`https://${host}`, siteOrigin) && new URL(`https://${host}`).hostname === host;

function isFilter(filter: string): boolean {
  if (!filter.includes('{account}')) return false;
  try {
    encodeFilter(filter.replaceAll('{account}', 'a'));
    return true;
  } catch {
    return false;
  }
}

/** The fields of a password way of its own (`oauth` uses the provider's, checked with the endpoints). */
function checkPassword(env: Env, p: PasswordSettings): void {
  if (p.kind === 'http') {
    if (!isSafeEndpoint(p.url, env.SITE_ORIGIN)) throw refused('url');
    if (p.auth === 'header' && !p.headerName) throw required('headerName');
    if (p.accountField === p.passwordField) throw refused('passwordField');
    if (p.accountField in p.extra || p.passwordField in p.extra) throw refused('extra');
    if (!p.successField !== !p.successValue) throw required(p.successField ? 'successValue' : 'successField');
    return;
  }
  if (p.kind !== 'ldap') return;
  if (!isSafeHost(p.host, env.SITE_ORIGIN)) throw refused('host');
  if (p.bind === 'pattern' && !p.pattern?.includes('{account}')) throw required('pattern');
  if (p.bind === 'service' && !p.bindDn) throw required('bindDn');
  if (p.bind === 'service' && !p.baseDn) throw required('baseDn');
  // The filter is used when an entry is searched for.
  if (p.baseDn && (p.bind === 'service' || !isDnPattern(p.pattern ?? '')) && !isFilter(p.filter)) throw refused('filter');
}

/** Everything saving the trust fields must satisfy, asked again when a draft is approved. */
function checkTrust(env: Env, t: Trust, domains: string[], enabled: boolean): void {
  if (!t.emailDomains.every((d) => domainWithin(d, domains)))
    throw new AppError('common.errValidation', { emailDomains: 'not a domain of this school' });
  if (t.way === 'password' && !t.password) throw required('way');
  const oauth = t.password?.kind === 'oauth';
  if (t.way === 'redirect' && !t.authorizationEndpoint) throw required('authorizationEndpoint');
  if (t.way === 'redirect' || oauth) {
    if (!t.tokenEndpoint) throw required('tokenEndpoint');
    if (!t.clientId) throw required('clientId');
  }
  if (t.password) checkPassword(env, t.password);
  for (const f of ENDPOINTS) {
    const address = t[f];
    if (address && !isSafeEndpoint(address, env.SITE_ORIGIN)) throw refused(f);
  }
  if (enabled) checkCanEnable(t);
  if (t.jwksUri && !t.issuer) throw new AppError('common.errValidation', { issuer: 'required with jwksUri' });
}

function checkCanEnable(t: Pick<Trust, 'way' | 'password' | 'jwksUri' | 'userinfoEndpoint' | 'emailDomains'>): void {
  // A password is only ever sent for an address of these domains.
  if (t.way === 'password' && t.emailDomains.length === 0) throw required('emailDomains');
  if ((t.way === 'redirect' || t.password?.kind === 'oauth') && !t.jwksUri && !t.userinfoEndpoint)
    throw new AppError('common.errValidation', { jwksUri: 'needs jwksUri or userinfoEndpoint' });
}

/** Refuses to put a password way in use that takes any password: nobody would notice, and every account of the school would be open. */
async function checkRefuses(env: Env, schoolId: string, t: Trust, sealed: string | null): Promise<void> {
  if (t.way !== 'password') return;
  const config: SsoConfig = { ...t, schoolId, enabled: false, buttonLabel: null, hasSecret: sealed !== null };
  const secret = sealed ? await unseal(env, sealed).catch(() => null) : null;
  if (await takesAnyPassword(env, config, secret)) throw refused('way', 'takes any password');
}

const secretNeeded = () =>
  new AppError('common.errValidation', { clientSecret: 'required when the token endpoint moves to another origin' });

/** The school, its live settings, its open draft and who made it: one statement. */
function viewStatement(env: Env, schoolId: string) {
  return createDb(env.UNIAUTH_DB)
    .select({ domains: schoolDomainList, sso: schoolSso, draft: schoolSsoDrafts, creator: users.displayName })
    .from(schools)
    .leftJoin(schoolSso, eq(schoolSso.schoolId, schools.id))
    .leftJoin(schoolSsoDrafts, eq(schoolSsoDrafts.schoolId, schools.id))
    .leftJoin(users, eq(users.id, schoolSsoDrafts.createdBy))
    .where(eq(schools.id, schoolId));
}
type Loaded = Awaited<ReturnType<typeof viewStatement>>[number];

async function load(env: Env, schoolId: string): Promise<Loaded & { school: string[] }> {
  const row = await viewStatement(env, schoolId).then(firstRow);
  if (!row) throw new AppError('common.errNotFound');
  return { ...row, school: row.domains?.split(' ') ?? [] };
}

const settingsOfDraft = (row: NonNullable<Loaded['draft']>) => parseDraft(row.settingsJson);

function toView(row: Loaded, canApprove: boolean) {
  let draft = null;
  if (row.draft) {
    const { keepSecret, ...trust } = settingsOfDraft(row.draft);
    draft = {
      ...trust,
      hasSecret: draftSecret({ ...trust, keepSecret }, row.draft.clientSecretSealed, row.sso) !== null,
      version: row.draft.version,
      createdAt: row.draft.createdAt,
      createdBy: { id: row.draft.createdBy ?? '', name: row.creator ?? '' },
    };
  }
  return { sso: row.sso ? toConfig(row.sso) : null, draft, canApprove };
}

export async function getSsoView(env: Env, schoolId: string, canApprove: boolean) {
  return toView(await load(env, schoolId), canApprove);
}

const liveStamp = (schoolId: string) => sql`(SELECT updated_at FROM school_sso WHERE school_id = ${schoolId})`;

const lockSchool = (env: Env, schoolId: string) =>
  createDb(env.UNIAUTH_DB).select({ id: schools.id }).from(schools).where(eq(schools.id, schoolId)).for('update');

/**
 * `writes` in one transaction behind the school's lock, then the view. `still` says whether what was read is still there; every
 * write has to hold to it on its own too, since the batch runs on whatever the answer is.
 */
async function writeLocked(env: Env, schoolId: string, still: SQL, writes: Statement[], canApprove: boolean) {
  const db = createDb(env.UNIAUTH_DB);
  const statements: Statement[] = [
    lockSchool(env, schoolId),
    rawStatement(db, sql`SELECT (${still}) AS ok`),
    ...writes,
    viewStatement(env, schoolId),
  ];
  const results: unknown[] = await runBatch(db, statements);
  if ((results[1] as { ok: boolean }[])[0]?.ok !== true) throw new AppError('common.errConflict');
  const [row] = results.at(-1) as [Loaded];
  return toView(row, canApprove);
}

/** A stamp later than the one read, so that two writes in the same millisecond still differ. */
const nextStamp = (live: SsoRow | null) => Math.max(now(), (live?.updatedAt ?? 0) + 1);

export async function putSso(env: Env, schoolId: string, input: Input, adminId: string, global: boolean) {
  const current = await load(env, schoolId);
  return global ? saveLive(env, schoolId, current, input, adminId) : saveBySchool(env, schoolId, current, input, adminId);
}

type Current = Awaited<ReturnType<typeof load>>;

/** A platform administrator's save: live, and approved by itself; an open draft goes. */
async function saveLive(env: Env, schoolId: string, { sso: live, draft, school }: Current, input: Input, adminId: string) {
  const trust = trustOf(input);
  const home = secretHome(trust);
  // The stored secret was entered for one server: another one does not get it unasked.
  if (input.clientSecret === undefined && live?.clientSecretSealed && home !== null && home !== secretHome(toConfig(live)))
    throw secretNeeded();
  checkTrust(env, trust, school, input.enabled);
  const secret =
    home === null || input.clientSecret === null
      ? null
      : input.clientSecret === undefined
        ? (live?.clientSecretSealed ?? null)
        : await seal(env, input.clientSecret);
  if (input.enabled) await checkRefuses(env, schoolId, trust, secret);
  const stamp = nextStamp(live);
  const row = {
    enabled: input.enabled ? 1 : 0,
    buttonLabel: input.buttonLabel ?? null,
    way: trust.way,
    passwordJson: trust.password && JSON.stringify(trust.password),
    issuer: trust.issuer,
    authorizationEndpoint: trust.authorizationEndpoint,
    tokenEndpoint: trust.tokenEndpoint,
    userinfoEndpoint: trust.userinfoEndpoint,
    jwksUri: trust.jwksUri,
    clientId: trust.clientId,
    clientSecretSealed: secret,
    scopes: trust.scopes,
    claimsJson: JSON.stringify(trust.claims),
    emailDomainsJson: JSON.stringify(trust.emailDomains),
    updatedAt: stamp,
    updatedBy: adminId,
  };
  const db = createDb(env.UNIAUTH_DB);
  const seen = live?.updatedAt ?? null;
  const unchanged = sql`${liveStamp(schoolId)} IS NOT DISTINCT FROM ${seen}::bigint`;
  const view = await writeLocked(
    env,
    schoolId,
    unchanged,
    [
      db.delete(schoolSsoDrafts).where(and(eq(schoolSsoDrafts.schoolId, schoolId), unchanged)),
      live
        ? db
            .update(schoolSso)
            .set(row)
            .where(and(eq(schoolSso.schoolId, schoolId), eq(schoolSso.updatedAt, live.updatedAt)))
        : db
            .insert(schoolSso)
            .values({ schoolId, ...row })
            .onConflictDoNothing(),
    ],
    true,
  );
  const fields = [
    ...changedFields(live ? trustOf(toConfig(live)) : null, trust),
    ...(input.enabled !== (live?.enabled === 1) ? ['enabled'] : []),
    ...((input.buttonLabel ?? null) !== (live?.buttonLabel ?? null) ? ['buttonLabel'] : []),
    ...(input.clientSecret !== undefined ? ['clientSecret'] : []),
  ];
  await record(env, adminId, schoolId, [
    { action: 'admin.school_sso_updated', detail: { enabled: input.enabled, fields } },
    ...(draft ? [{ action: 'admin.school_sso_draft_deleted' }] : []),
  ]);
  return view;
}

/** A school's save: its own fields live at once, any change of trust as a draft. */
async function saveBySchool(env: Env, schoolId: string, { sso: live, draft, school }: Current, input: Input, adminId: string) {
  if (!live && input.enabled) throw new AppError('admin.errSsoNotApproved');
  const trust = trustOf(input);
  const approved = live ? trustOf(toConfig(live)) : null;
  const drafting = !approved || changedFields(approved, trust).length > 0;
  const db = createDb(env.UNIAUTH_DB);
  const seen = live?.updatedAt ?? null;
  const unchanged = sql`${liveStamp(schoolId)} IS NOT DISTINCT FROM ${seen}::bigint`;
  const writes: Statement[] = [];
  const events: Event[] = [];

  const own: Partial<typeof schoolSso.$inferInsert> = {};
  const ownFields: string[] = [];
  if (live && approved) {
    if (input.enabled) checkCanEnable(approved);
    if (input.enabled && live.enabled !== 1) await checkRefuses(env, schoolId, approved, live.clientSecretSealed);
    if (input.enabled !== (live.enabled === 1)) {
      own.enabled = input.enabled ? 1 : 0;
      ownFields.push('enabled');
    }
    if (input.buttonLabel !== undefined && input.buttonLabel !== live.buttonLabel) {
      own.buttonLabel = input.buttonLabel;
      ownFields.push('buttonLabel');
    }
    if (!drafting && input.clientSecret !== undefined) {
      own.clientSecretSealed = input.clientSecret === null ? null : await seal(env, input.clientSecret);
      ownFields.push('clientSecret');
    }
  }

  if (drafting) {
    checkTrust(env, trust, school, live?.enabled === 1);
    const home = secretHome(trust);
    const before = draft && settingsOfDraft(draft);
    let sealed: string | null = null;
    let keepSecret = false;
    if (home === null) sealed = null;
    else if (typeof input.clientSecret === 'string') sealed = await seal(env, input.clientSecret);
    else if (input.clientSecret === undefined) {
      // The draft's own secret stays while its destination does; else the approved one, to where it went.
      if (draft?.clientSecretSealed && before && secretHome(before) === home) sealed = draft.clientSecretSealed;
      else if (live?.clientSecretSealed) {
        if (secretHome(toConfig(live)) !== home) throw secretNeeded();
        keepSecret = true;
      }
    }
    const settings = JSON.stringify({ ...trust, keepSecret } satisfies DraftSettings);
    const at = now();
    writes.push(
      rawStatement(
        db,
        sql`INSERT INTO school_sso_drafts (school_id, settings_json, client_secret_sealed, version, created_by, created_at)
            SELECT ${schoolId}, ${settings}, ${sealed}, ${at}::bigint, ${adminId}, ${at}::bigint WHERE ${unchanged}
            ON CONFLICT (school_id) DO UPDATE SET settings_json = excluded.settings_json,
              client_secret_sealed = excluded.client_secret_sealed,
              version = GREATEST(school_sso_drafts.version + 1, excluded.version),
              created_by = excluded.created_by, created_at = excluded.created_at`,
      ),
    );
    const fields = [...changedFields(approved, trust), ...(typeof input.clientSecret === 'string' ? ['clientSecret'] : [])];
    events.push({ action: 'admin.school_sso_drafted', detail: { fields } });
  } else if (draft) {
    writes.push(db.delete(schoolSsoDrafts).where(and(eq(schoolSsoDrafts.schoolId, schoolId), unchanged)));
    events.push({ action: 'admin.school_sso_draft_deleted' });
  }

  // Last: the writes above are conditional on the stamp this one moves.
  if (live && ownFields.length > 0) {
    writes.push(
      db
        .update(schoolSso)
        .set({ ...own, updatedAt: nextStamp(live), updatedBy: adminId })
        .where(and(eq(schoolSso.schoolId, schoolId), eq(schoolSso.updatedAt, live.updatedAt))),
    );
    events.unshift({ action: 'admin.school_sso_updated', detail: { enabled: input.enabled, fields: ownFields } });
  }
  const view = await writeLocked(env, schoolId, unchanged, writes, false);
  await record(env, adminId, schoolId, events);
  return view;
}

/** Make the draft the live settings, if it is still the version that was shown. A first approval leaves sign-in off. */
export async function approveSsoDraft(env: Env, schoolId: string, version: number, adminId: string) {
  const { sso: live, draft, school } = await load(env, schoolId);
  if (!draft || draft.version !== version) throw new AppError('common.errConflict');
  const settings = settingsOfDraft(draft);
  const { keepSecret, ...trust } = settings;
  checkTrust(env, trust, school, live?.enabled === 1);
  const home = secretHome(trust);
  if (keepSecret && live?.clientSecretSealed && home !== null && secretHome(toConfig(live)) !== home) throw secretNeeded();
  const secret = home === null ? null : draftSecret(settings, draft.clientSecretSealed, live);
  if (live?.enabled === 1) await checkRefuses(env, schoolId, trust, secret);
  const stamp = nextStamp(live);
  const db = createDb(env.UNIAUTH_DB);
  const o = schoolSsoDrafts;
  const shown = sql`EXISTS (SELECT 1 FROM school_sso_drafts WHERE school_id = ${schoolId} AND version = ${version}::bigint)`;
  const row = {
    way: trust.way,
    passwordJson: trust.password && JSON.stringify(trust.password),
    issuer: trust.issuer,
    authorizationEndpoint: trust.authorizationEndpoint,
    tokenEndpoint: trust.tokenEndpoint,
    userinfoEndpoint: trust.userinfoEndpoint,
    jwksUri: trust.jwksUri,
    clientId: trust.clientId,
    clientSecretSealed: secret,
    scopes: trust.scopes,
    claimsJson: JSON.stringify(trust.claims),
    emailDomainsJson: JSON.stringify(trust.emailDomains),
    updatedAt: stamp,
    updatedBy: adminId,
  };
  const view = await writeLocked(
    env,
    schoolId,
    sql`${liveStamp(schoolId)} IS NOT DISTINCT FROM ${live?.updatedAt ?? null}::bigint AND ${shown}`,
    [
      live
        ? db
            .update(schoolSso)
            .set(row)
            .where(and(eq(schoolSso.schoolId, schoolId), eq(schoolSso.updatedAt, live.updatedAt), shown))
        : rawStatement(
            db,
            sql`INSERT INTO school_sso (school_id, issuer, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
                  client_id, client_secret_sealed, scopes, claims_json, email_domains_json, updated_at, updated_by, way, password_json)
                SELECT ${schoolId}, ${row.issuer}, ${row.authorizationEndpoint}, ${row.tokenEndpoint}, ${row.userinfoEndpoint},
                  ${row.jwksUri}, ${row.clientId}, ${row.clientSecretSealed}, ${row.scopes}, ${row.claimsJson}, ${row.emailDomainsJson},
                  ${stamp}::bigint, ${adminId}, ${row.way}, ${row.passwordJson} WHERE ${shown}
                ON CONFLICT (school_id) DO NOTHING`,
          ),
      db.delete(o).where(and(eq(o.schoolId, schoolId), eq(o.version, version), sql`${liveStamp(schoolId)} = ${stamp}::bigint`)),
    ],
    true,
  );
  await record(env, adminId, schoolId, [
    {
      action: 'admin.school_sso_approved',
      detail: { fields: changedFields(live ? trustOf(toConfig(live)) : null, trust) },
    },
  ]);
  await edgePurge(env, PURGE_SSO);
  return view;
}

export async function deleteSsoDraft(env: Env, schoolId: string, adminId: string): Promise<void> {
  const db = createDb(env.UNIAUTH_DB);
  const [, gone] = await runBatch(db, [
    lockSchool(env, schoolId),
    db.delete(schoolSsoDrafts).where(eq(schoolSsoDrafts.schoolId, schoolId)),
  ]);
  if (writtenRows(gone) > 0) await record(env, adminId, schoolId, [{ action: 'admin.school_sso_draft_deleted' }]);
}

/** Platform only: the live settings and any draft. */
export async function deleteSso(env: Env, schoolId: string, adminId: string): Promise<void> {
  const db = createDb(env.UNIAUTH_DB);
  await runBatch(db, [
    lockSchool(env, schoolId),
    db.delete(schoolSsoDrafts).where(eq(schoolSsoDrafts.schoolId, schoolId)),
    db.delete(schoolSso).where(eq(schoolSso.schoolId, schoolId)),
  ]);
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.school_sso_deleted', schoolId, detail: { schoolId } });
  await edgePurge(env, PURGE_SSO);
}

interface Event {
  action: string;
  detail?: Record<string, unknown>;
}

/** The audit rows of one save, in one round trip; a live change also clears the sign-in page's list. */
async function record(env: Env, adminId: string, schoolId: string, events: Event[]): Promise<void> {
  if (events.length === 0) return;
  const rows = await Promise.all(
    events.map((e) =>
      auditStatement(env, { actorId: adminId, actorKind: 'admin', action: e.action, schoolId, detail: { schoolId, ...e.detail } }),
    ),
  );
  await runBatch(
    createDb(env.UNIAUTH_DB),
    rows.map((r) => r.statement),
  );
  if (events.some((e) => e.action === 'admin.school_sso_updated')) await edgePurge(env, PURGE_SSO);
}

// ── discovery ──

const DISCOVERY_TIMEOUT_MS = 8000;
const DISCOVERIES_PER_HOUR = 20;

/**
 * The endpoints and scopes of `<issuer>/.well-known/openid-configuration`, to fill the form with. The school names the address,
 * so it is asked under the rules of a sign-in's requests, and nothing but what passes them comes back.
 */
export async function discoverSso(env: Env, issuer: string, userId: string) {
  await windowCap(env, `sso-discover:${userId}`, DISCOVERIES_PER_HOUR, 3600);
  if (!isSafeEndpoint(issuer, env.SITE_ORIGIN) || /[?#]/.test(issuer)) throw refused('issuer', 'not allowed');
  let doc: Record<string, unknown> | null;
  try {
    const res = await schoolFetch(
      `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) },
      env.SITE_ORIGIN,
    );
    if (!res.ok) throw new Error(`discovery HTTP ${res.status}`);
    doc = await readSchoolJson<Record<string, unknown> | null>(res);
  } catch {
    throw refused('issuer', 'discovery failed');
  }
  if (doc?.issuer !== issuer) throw refused('issuer', 'the document names another issuer');
  const endpoint = (field: (typeof ENDPOINTS)[number], name: string, required: boolean): string | null => {
    const value = doc[name];
    if (value === undefined && !required) return null;
    if (typeof value !== 'string' || value.length > 500 || !isSafeEndpoint(value, env.SITE_ORIGIN)) throw refused(field, 'not allowed');
    return value;
  };
  const scopes = Array.isArray(doc.scopes_supported) ? (doc.scopes_supported as unknown[]) : [];
  return {
    authorizationEndpoint: endpoint('authorizationEndpoint', 'authorization_endpoint', true),
    tokenEndpoint: endpoint('tokenEndpoint', 'token_endpoint', true),
    userinfoEndpoint: endpoint('userinfoEndpoint', 'userinfo_endpoint', false),
    jwksUri: endpoint('jwksUri', 'jwks_uri', false),
    scopes: scopes.filter((s): s is string => typeof s === 'string' && s.length <= 100).slice(0, 50),
  };
}
