/**
 * Passkeys (WebAuthn), RP ID cycleuni.com. Challenges live 2 minutes in a Durable Object and can be taken once. A passkey is
 * a sign-in method of its own (discoverable credential) and, for accounts with `passkey_required`, the second step after
 * a password, Google/Apple or the school's sign-in. UniBooks' old passkeys are not migrated (different RP ID): people add them again here.
 */
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { isoBase64URL, isoUint8Array } from '@simplewebauthn/server/helpers';
import { and, asc, count, eq, ne, sql } from 'drizzle-orm';
import { clients, createDb, firstRow, passkeys, runBatch, type Statement, userIdentities, users, writtenRows } from '../db';
import type { Env } from '../env';
import { staffSignInEnforced } from '../lib/environment';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { providerOf } from '../lib/passkeyProviders';
import { MINUTE, now } from '../lib/time';
import { resolveMailLang, type LangHint } from '../mail/locales';
import type { Amr } from '../rpc/types';
import { audit } from './audit';
import { requireRecent } from './profile';
import { refuseIfRestricted } from './sanctions';
import { endPasswordSessionsStatement, holdsStaffRole } from './staff';
import { eventIntent, publishEvent } from './events';
import type { AuthSession, SchoolClaims } from './sessions';
import { findById, requireLiveUser, type UserRow } from './users';

import { z } from 'zod';

/** Shape check of what the browser's WebAuthn JSON carries; the library does the cryptographic checks. */
const b64 = z.string().min(1).max(20000);
export const authenticationResponse = z.object({
  id: z.string().min(1).max(1024),
  rawId: b64,
  type: z.literal('public-key'),
  response: z.object({ clientDataJSON: b64, authenticatorData: b64, signature: b64, userHandle: b64.optional() }),
  clientExtensionResults: z.record(z.string(), z.unknown()),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
});
export const registrationResponse = z.object({
  id: z.string().min(1).max(1024),
  rawId: b64,
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: b64,
    attestationObject: b64,
    transports: z.array(z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'])).optional(),
  }),
  clientExtensionResults: z.record(z.string(), z.unknown()),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
});
export const asAuthentication = (v: z.infer<typeof authenticationResponse>) => v as unknown as AuthenticationResponseJSON;
export const asRegistration = (v: z.infer<typeof registrationResponse>) => v as unknown as RegistrationResponseJSON;

/** Seam for tests: a real authenticator response cannot be produced without a browser. */
export const webauthn = { verifyRegistrationResponse, verifyAuthenticationResponse };

const CHALLENGE_TTL = 2 * MINUTE;
/** The sign-in page's request waits in the e-mail field's suggestions, renewed before this (web/src/lib/passkey-autofill.ts). */
const LOGIN_CHALLENGE_TTL = 10 * MINUTE;
/** How long a first factor proven by redirect waits for the sign-in page to ask for its second step. */
export const PENDING_TTL = 5 * MINUTE;
export const MAX_PASSKEYS = 10;

type Challenge =
  | { type: 'reg'; challenge: string; userId: string }
  | { type: 'auth'; challenge: string }
  | { type: 'mfa'; challenge: string; userId: string; first: Amr; school?: SchoolClaims | undefined }
  | { type: 'pending'; userId: string; first: Amr; school?: SchoolClaims | undefined };

const stub = async (env: Env, id: string) =>
  env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(`challenge:${await sha256Hex(id)}`));

async function putChallenge(env: Env, c: Challenge, ttl = CHALLENGE_TTL): Promise<string> {
  const id = randomToken(24);
  await (await stub(env, id)).put(JSON.stringify(c), ttl);
  return id;
}

async function takeChallenge<T extends Challenge['type']>(env: Env, id: string, type: T): Promise<Extract<Challenge, { type: T }>> {
  const raw = await (await stub(env, id)).take();
  const c = raw ? (JSON.parse(raw) as Challenge) : null;
  if (!c || c.type !== type) throw new AppError('auth.errPasskeyChallenge');
  return c as Extract<Challenge, { type: T }>;
}

const rp = (env: Env) => ({ rpID: env.RP_ID, rpName: 'CycleUni' });

/**
 * Related Origin Requests: the RP ID stays cycleuni.com, but a product's page (e.g. https://unibooks.app) may run the
 * ceremony when cycleuni.com/.well-known/webauthn lists its origin. The HTTP routes only ever see SITE_ORIGIN; the RPC
 * calls also accept the calling client's own `allowed_origins`. The product passes the browser origin it saw, and it must
 * match one of those exactly (the library then checks clientDataJSON against that single origin).
 */
export async function allowedOrigins(env: Env, clientId?: string): Promise<string[]> {
  if (!clientId) return [env.SITE_ORIGIN];
  const row = await createDb(env.UNIAUTH_DB)
    .select({ allowed_origins: clients.allowedOrigins })
    .from(clients)
    .where(and(eq(clients.id, clientId), sql`${clients.isActive} = 1`))
    .then(firstRow);
  if (!row) throw new AppError('common.errForbidden');
  return [env.SITE_ORIGIN, ...(JSON.parse(row.allowed_origins) as string[])];
}

/** `origin` unset means SITE_ORIGIN (the HTTP routes). Anything outside the allowed set is refused. */
async function resolveOrigin(env: Env, caller: Caller): Promise<string> {
  const target = caller.origin ?? env.SITE_ORIGIN;
  // An RPC call already holds the product's row (its `run()` guard): its `allowed_origins` spares a second read.
  const allowed =
    caller.clientId && caller.allowedOrigins !== undefined
      ? [env.SITE_ORIGIN, ...(JSON.parse(caller.allowedOrigins) as string[])]
      : await allowedOrigins(env, caller.clientId);
  if (!allowed.includes(target)) throw new AppError('common.errForbiddenOrigin');
  return target;
}

/** Who is asking: the product binding (RPC) and the browser origin it reports. HTTP callers pass nothing. */
export interface Caller {
  clientId?: string | undefined;
  origin?: string | undefined;
  /** The client's `allowed_origins` JSON as the RPC guard already read it (only with `clientId`). */
  allowedOrigins?: string | undefined;
}

interface PasskeyRow {
  id: string;
  user_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
  device_type: string;
  backed_up: number;
  aaguid: string | null;
  name: string;
  created_at: number;
  last_used_at: number | null;
}
const PK = {
  id: passkeys.id,
  user_id: passkeys.userId,
  public_key: passkeys.publicKey,
  counter: passkeys.counter,
  transports: passkeys.transports,
  device_type: passkeys.deviceType,
  backed_up: passkeys.backedUp,
  aaguid: passkeys.aaguid,
  name: passkeys.name,
  created_at: passkeys.createdAt,
  last_used_at: passkeys.lastUsedAt,
};

const ownPasskeys = (env: Env, userId: string): Promise<PasskeyRow[]> =>
  createDb(env.UNIAUTH_DB).select(PK).from(passkeys).where(eq(passkeys.userId, userId));

const transportsOf = (r: PasskeyRow) => (r.transports ? (JSON.parse(r.transports) as AuthenticatorTransportFuture[]) : undefined);
type AuthenticatorTransportFuture = NonNullable<RegistrationResponseJSON['response']['transports']>[number];

export async function listPasskeys(env: Env, userId: string) {
  const results = await createDb(env.UNIAUTH_DB)
    .select(PK)
    .from(passkeys)
    .where(eq(passkeys.userId, userId))
    .orderBy(asc(passkeys.createdAt));
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    deviceType: r.device_type,
    backedUp: r.backed_up === 1,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    aaguid: r.aaguid,
    ...providerOf(env, r.aaguid),
  }));
}

// ── registration (signed in, recent) ──

export async function registrationOptions(env: Env, session: AuthSession) {
  requireRecent(session);
  return registrationOptionsFor(env, session.userId, {});
}

/** The shared part; the HTTP wrapper checked the session's recency, a product checks its own. */
export async function registrationOptionsFor(env: Env, userId: string, caller: Caller) {
  await resolveOrigin(env, caller);
  const user = await requireLiveUser(env, userId);
  if (user.email_verified_at === null) throw new AppError('auth.errEmailUnverified');
  const own = await ownPasskeys(env, user.id);
  if (own.length >= MAX_PASSKEYS) throw new AppError('auth.errPasskeyLimit');
  const { rpID, rpName } = rp(env);
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.email,
    userID: isoUint8Array.fromUTF8String(user.id),
    attestationType: 'none',
    excludeCredentials: own.map((p) => ({ id: p.id, ...(transportsOf(p) ? { transports: transportsOf(p) } : {}) })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return { challengeId: await putChallenge(env, { type: 'reg', challenge: options.challenge, userId: user.id }), options };
}

export async function verifyRegistration(
  env: Env,
  session: AuthSession,
  input: { challengeId: string; response: RegistrationResponseJSON; name?: string | undefined } & LangHint,
) {
  requireRecent(session);
  return verifyRegistrationFor(env, session.userId, input, {});
}

export async function verifyRegistrationFor(
  env: Env,
  userId: string,
  input: { challengeId: string; response: RegistrationResponseJSON; name?: string | undefined } & LangHint,
  caller: Caller,
) {
  const expectedOrigin = await resolveOrigin(env, caller);
  const user = await requireLiveUser(env, userId);
  if (user.email_verified_at === null) throw new AppError('auth.errEmailUnverified');
  const c = await takeChallenge(env, input.challengeId, 'reg');
  if (c.userId !== user.id) throw new AppError('auth.errPasskeyChallenge');
  const { rpID } = rp(env);
  let info;
  try {
    const v = await webauthn.verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: c.challenge,
      expectedOrigin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
    if (!v.verified) throw new Error('unverified');
    info = v.registrationInfo;
  } catch {
    throw new AppError('auth.errPasskeyFailed');
  }
  const transports = info.credential.transports ?? input.response.response.transports;
  const name = (input.name?.trim() || providerOf(env, info.aaguid).provider || 'Passkey').slice(0, 60);
  const at = now();
  // A staff member's powers wake up with the first passkey: the products' event is written by the same batch.
  const staffIntent = (await holdsStaffRole(env, user.id)) ? eventIntent(env, passkeyDraft(user.id)) : null;
  try {
    const db = createDb(env.UNIAUTH_DB);
    await runBatch(db, [
      db.insert(passkeys).values({
        id: info.credential.id,
        userId: user.id,
        publicKey: isoBase64URL.fromBuffer(info.credential.publicKey),
        counter: info.credential.counter,
        transports: transports?.length ? JSON.stringify(transports) : null,
        deviceType: info.credentialDeviceType,
        backedUp: info.credentialBackedUp ? 1 : 0,
        aaguid: info.aaguid,
        name,
        rpId: rpID,
        createdAt: at,
      }),
      // Staff (production): the first method besides the password wakes their powers; sessions a password opened end (docs/07 §7.1).
      endPasswordSessionsStatement(env, user.id, at, 'first_method'),
      ...(staffIntent?.statements ?? []),
    ]);
  } catch {
    throw new AppError('common.errConflict', { passkey: 'exists' });
  }
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'passkey.added' });
  try {
    await env.UNIAUTH_MAIL_QUEUE.send({
      type: 'passkey_added',
      to: user.email,
      name: user.display_name,
      lang: resolveMailLang(input, user.locale),
      passkeyName: name,
    });
  } catch (e) {
    console.error('passkey notice not queued', e instanceof Error ? e.message : 'unknown');
  }
  if (staffIntent) await publishEvent(env, passkeyDraft(user.id), { intent: staffIntent });
  return { id: info.credential.id, name };
}

export const passkeyDraft = (userId: string) => ({ type: 'standing.changed', userId, reason: 'passkey' }) as const;

export async function deletePasskey(env: Env, session: AuthSession, id: string): Promise<void> {
  requireRecent(session);
  await deletePasskeyFor(env, session.userId, id);
}

export async function renamePasskey(env: Env, userId: string, id: string, rawName: string): Promise<{ id: string; name: string }> {
  const user = await requireLiveUser(env, userId);
  const name = rawName.trim().slice(0, 60);
  if (!name) throw new AppError('common.errValidation', { name: 'required' });
  const res = await createDb(env.UNIAUTH_DB)
    .update(passkeys)
    .set({ name })
    .where(and(eq(passkeys.id, id), eq(passkeys.userId, user.id)));
  if (writtenRows(res) === 0) throw new AppError('common.errNotFound');
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'passkey.renamed' });
  return { id, name };
}

export async function deletePasskeyFor(env: Env, userId: string, id: string): Promise<void> {
  const user = await requireLiveUser(env, userId);
  const db = createDb(env.UNIAUTH_DB);
  const mine = await db
    .select({ id: passkeys.id })
    .from(passkeys)
    .where(and(eq(passkeys.id, id), eq(passkeys.userId, user.id)))
    .then(firstRow);
  if (!mine) throw new AppError('common.errNotFound');
  const [others] = await db
    .select({ n: count() })
    .from(passkeys)
    .where(and(eq(passkeys.userId, user.id), ne(passkeys.id, id)));
  const [ids] = await db.select({ n: count() }).from(userIdentities).where(eq(userIdentities.userId, user.id));
  // Production: a method besides the password is what makes staff powers count (docs/07 §7.1): the last one stays.
  const staff = await holdsStaffRole(env, user.id);
  if (staff && staffSignInEnforced(env) && (others?.n ?? 0) + (ids?.n ?? 0) === 0) throw new AppError('auth.errStaffPasskeyRequired');
  if ((others?.n ?? 0) + (ids?.n ?? 0) + (user.password_hash ? 1 : 0) === 0) throw new AppError('auth.errLastSignInMethod');
  const intent = staff ? eventIntent(env, passkeyDraft(user.id)) : null;
  const statements: Statement[] = [
    db.delete(passkeys).where(eq(passkeys.id, id)),
    // Without a passkey left the second step could never be answered: switch it off rather than lock the owner out.
    ...((others?.n ?? 0) === 0 ? [db.update(users).set({ passkeyRequired: 0, updatedAt: now() }).where(eq(users.id, user.id))] : []),
    ...(intent?.statements ?? []),
  ];
  await runBatch(db, statements);
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'passkey.removed' });
  if (intent) await publishEvent(env, passkeyDraft(user.id), { intent });
}

export async function setPasskeyRequired(env: Env, session: AuthSession, on: boolean): Promise<void> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  if (on && (await listPasskeys(env, user.id)).length === 0) throw new AppError('auth.errPasskeyNeeded');
  await createDb(env.UNIAUTH_DB)
    .update(users)
    .set({ passkeyRequired: on ? 1 : 0, updatedAt: now() })
    .where(eq(users.id, user.id));
  await audit(env, { actorId: user.id, actorKind: 'user', action: on ? 'passkey.required_on' : 'passkey.required_off' });
}

// ── sign-in ──

export async function loginOptions(env: Env, caller: Caller = {}) {
  await resolveOrigin(env, caller);
  const options = await generateAuthenticationOptions({ rpID: env.RP_ID, userVerification: 'required', allowCredentials: [] });
  return { challengeId: await putChallenge(env, { type: 'auth', challenge: options.challenge }, LOGIN_CHALLENGE_TTL), options };
}

async function checkAssertion(
  env: Env,
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
  expectedOrigin: string,
  userId?: string,
): Promise<{ user: UserRow }> {
  const row = await createDb(env.UNIAUTH_DB).select(PK).from(passkeys).where(eq(passkeys.id, response.id)).then(firstRow);
  if (!row || (userId !== undefined && row.user_id !== userId)) throw new AppError('auth.errPasskeyFailed');
  const user = await findById(env, row.user_id);
  if (!user || user.deleted_at !== null) throw new AppError('auth.errPasskeyFailed');
  let info;
  try {
    const v = await webauthn.verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin,
      expectedRPID: env.RP_ID,
      credential: {
        id: row.id,
        publicKey: isoBase64URL.toBuffer(row.public_key),
        counter: row.counter,
        ...(transportsOf(row) ? { transports: transportsOf(row) } : {}),
      },
      requireUserVerification: true,
    });
    if (!v.verified) throw new Error('unverified');
    info = v.authenticationInfo;
  } catch {
    throw new AppError('auth.errPasskeyFailed');
  }
  await createDb(env.UNIAUTH_DB)
    .update(passkeys)
    .set({ counter: info.newCounter, backedUp: info.credentialBackedUp ? 1 : 0, lastUsedAt: now() })
    .where(eq(passkeys.id, row.id));
  await refuseIfRestricted(env, user);
  return { user };
}

/**
 * A passkey on its own signs in (it is already two factors: possession and the user verification). With [userId], only that
 * account's passkeys count (a product's `reauthProof`).
 */
export async function loginWithPasskey(
  env: Env,
  input: { challengeId: string; response: AuthenticationResponseJSON },
  caller: Caller = {},
  userId?: string,
): Promise<UserRow> {
  const expectedOrigin = await resolveOrigin(env, caller); // before the challenge is spent
  const c = await takeChallenge(env, input.challengeId, 'auth');
  return (await checkAssertion(env, input.response, c.challenge, expectedOrigin, userId)).user;
}

/** After a first factor for an account with `passkey_required`: the options limited to the account's own passkeys. */
export async function beginSecondFactor(env: Env, user: UserRow, first: Amr, school?: SchoolClaims) {
  const own = await ownPasskeys(env, user.id);
  if (own.length === 0) throw new AppError('auth.errSecondFactorRequired');
  const options = await generateAuthenticationOptions({
    rpID: env.RP_ID,
    userVerification: 'required',
    allowCredentials: own.map((p) => ({ id: p.id, ...(transportsOf(p) ? { transports: transportsOf(p) } : {}) })),
  });
  return { challengeId: await putChallenge(env, { type: 'mfa', challenge: options.challenge, userId: user.id, first, school }), options };
}

/**
 * A first factor proven by a full-page redirect (Google, Apple, the school): there is no page to answer a challenge yet, so what was
 * proven is kept until the sign-in page asks. The id goes into an HttpOnly cookie of that browser, never into a URL; it opens
 * nothing by itself.
 */
export function holdSecondFactor(env: Env, user: UserRow, first: Amr, school?: SchoolClaims): Promise<string> {
  return putChallenge(env, { type: 'pending', userId: user.id, first, school }, PENDING_TTL);
}

/** Trade what `holdSecondFactor` kept, once, for the challenge a password sign-in gets at once. */
export async function resumeSecondFactor(env: Env, id: string) {
  const p = await takeChallenge(env, id, 'pending');
  const user = await findById(env, p.userId);
  if (!user || user.deleted_at !== null) throw new AppError('auth.errPasskeyChallenge');
  return beginSecondFactor(env, user, p.first, p.school);
}

export async function completeSecondFactor(
  env: Env,
  input: { challengeId: string; response: AuthenticationResponseJSON },
): Promise<{ user: UserRow; first: Amr; school?: SchoolClaims | undefined }> {
  const c = await takeChallenge(env, input.challengeId, 'mfa'); // one try per challenge: a wrong answer means signing in again
  const { user } = await checkAssertion(env, input.response, c.challenge, env.SITE_ORIGIN, c.userId);
  return { user, first: c.first, school: c.school };
}
