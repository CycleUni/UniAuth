/**
 * Passkeys (WebAuthn), RP ID cycleuni.com. Challenges live 2 minutes in a Durable Object and can be taken once. A passkey is
 * a sign-in method of its own (discoverable credential) and, for accounts with `passkey_required`, the second step after
 * a password or Google/Apple. UniBooks' old passkeys are not migrated (different RP ID): people add them again here.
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
import type { Env } from '../env';
import { staffPasskeyEnforced } from '../lib/environment';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { MINUTE, now } from '../lib/time';
import { resolveMailLang, type LangHint } from '../mail/locales';
import type { Amr } from '../rpc/types';
import { audit } from './audit';
import { requireRecent } from './profile';
import { refuseIfRestricted } from './sanctions';
import { enforcePasskeyStatement, holdsStaffRole } from './staff';
import { publishEvent } from './events';
import type { AuthSession } from './sessions';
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
export const MAX_PASSKEYS = 10;

type Challenge =
  | { type: 'reg'; challenge: string; userId: string }
  | { type: 'auth'; challenge: string }
  | { type: 'mfa'; challenge: string; userId: string; first: Amr };

const stub = async (env: Env, id: string) =>
  env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(`challenge:${await sha256Hex(id)}`));

async function putChallenge(env: Env, c: Challenge): Promise<string> {
  const id = randomToken(24);
  await (await stub(env, id)).put(JSON.stringify(c), CHALLENGE_TTL);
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
  const row = await env.UNIAUTH_DB.prepare('SELECT allowed_origins FROM clients WHERE id = ? AND is_active = 1')
    .bind(clientId)
    .first<{ allowed_origins: string }>();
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
const PK = 'id, user_id, public_key, counter, transports, device_type, backed_up, aaguid, name, created_at, last_used_at';

const transportsOf = (r: PasskeyRow) => (r.transports ? (JSON.parse(r.transports) as AuthenticatorTransportFuture[]) : undefined);
type AuthenticatorTransportFuture = NonNullable<RegistrationResponseJSON['response']['transports']>[number];

export async function listPasskeys(env: Env, userId: string) {
  const { results } = await env.UNIAUTH_DB.prepare(`SELECT ${PK} FROM passkeys WHERE user_id = ? ORDER BY created_at`)
    .bind(userId)
    .all<PasskeyRow>();
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    deviceType: r.device_type,
    backedUp: r.backed_up === 1,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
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
  const own = (await env.UNIAUTH_DB.prepare(`SELECT ${PK} FROM passkeys WHERE user_id = ?`).bind(user.id).all<PasskeyRow>()).results;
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
  const name = (input.name?.trim() || (info.credentialDeviceType === 'multiDevice' ? 'Passkey (synced)' : 'Passkey')).slice(0, 60);
  const at = now();
  try {
    await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare(
        'INSERT INTO passkeys (id, user_id, public_key, counter, transports, device_type, backed_up, aaguid, name, rp_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(
        info.credential.id,
        user.id,
        isoBase64URL.fromBuffer(info.credential.publicKey),
        info.credential.counter,
        transports?.length ? JSON.stringify(transports) : null,
        info.credentialDeviceType,
        info.credentialBackedUp ? 1 : 0,
        info.aaguid,
        name,
        rpID,
        at,
      ),
      // Staff (production): from the first passkey on the account requires it, and sessions made without one end (docs/08 D.2).
      enforcePasskeyStatement(env, user.id, at),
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
  // A staff member's powers wake up with the first passkey: tell the products now (their snapshot's version just went up).
  if (await holdsStaffRole(env, user.id)) await publishEvent(env, { type: 'standing.changed', userId: user.id, reason: 'passkey' });
  return { id: info.credential.id, name };
}

export async function deletePasskey(env: Env, session: AuthSession, id: string): Promise<void> {
  requireRecent(session);
  await deletePasskeyFor(env, session.userId, id);
}

export async function renamePasskey(env: Env, userId: string, id: string, rawName: string): Promise<{ id: string; name: string }> {
  const user = await requireLiveUser(env, userId);
  const name = rawName.trim().slice(0, 60);
  if (!name) throw new AppError('common.errValidation', { name: 'required' });
  const res = await env.UNIAUTH_DB.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').bind(name, id, user.id).run();
  if (res.meta.changes === 0) throw new AppError('common.errNotFound');
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'passkey.renamed' });
  return { id, name };
}

export async function deletePasskeyFor(env: Env, userId: string, id: string): Promise<void> {
  const user = await requireLiveUser(env, userId);
  const mine = await env.UNIAUTH_DB.prepare('SELECT id FROM passkeys WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!mine) throw new AppError('common.errNotFound');
  const [others, ids] = await Promise.all([
    env.UNIAUTH_DB.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ? AND id != ?').bind(user.id, id).first<{ n: number }>(),
    env.UNIAUTH_DB.prepare('SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ?').bind(user.id).first<{ n: number }>(),
  ]);
  // Production: the passkey of a staff member is what makes their powers count (docs/08 D.2): the last one stays.
  const staff = await holdsStaffRole(env, user.id);
  if (staff && staffPasskeyEnforced(env) && (others?.n ?? 0) === 0) throw new AppError('auth.errStaffPasskeyRequired');
  if ((others?.n ?? 0) + (ids?.n ?? 0) + (user.password_hash ? 1 : 0) === 0) throw new AppError('auth.errLastSignInMethod');
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare('DELETE FROM passkeys WHERE id = ?').bind(id),
    // Without a passkey left the second step could never be answered: switch it off rather than lock the owner out.
    ...((others?.n ?? 0) === 0
      ? [env.UNIAUTH_DB.prepare('UPDATE users SET passkey_required = 0, updated_at = ? WHERE id = ?').bind(now(), user.id)]
      : []),
  ]);
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'passkey.removed' });
  if (staff) await publishEvent(env, { type: 'standing.changed', userId: user.id, reason: 'passkey' });
}

export async function setPasskeyRequired(env: Env, session: AuthSession, on: boolean): Promise<void> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  if (on && (await listPasskeys(env, user.id)).length === 0) throw new AppError('auth.errPasskeyNeeded');
  if (!on && staffPasskeyEnforced(env) && (await holdsStaffRole(env, user.id))) throw new AppError('auth.errStaffPasskeyRequired');
  await env.UNIAUTH_DB.prepare('UPDATE users SET passkey_required = ?, updated_at = ? WHERE id = ?')
    .bind(on ? 1 : 0, now(), user.id)
    .run();
  await audit(env, { actorId: user.id, actorKind: 'user', action: on ? 'passkey.required_on' : 'passkey.required_off' });
}

// ── sign-in ──

export async function loginOptions(env: Env, caller: Caller = {}) {
  await resolveOrigin(env, caller);
  const options = await generateAuthenticationOptions({ rpID: env.RP_ID, userVerification: 'required', allowCredentials: [] });
  return { challengeId: await putChallenge(env, { type: 'auth', challenge: options.challenge }), options };
}

async function checkAssertion(
  env: Env,
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
  expectedOrigin: string,
  userId?: string,
): Promise<{ user: UserRow }> {
  const row = await env.UNIAUTH_DB.prepare(`SELECT ${PK} FROM passkeys WHERE id = ?`).bind(response.id).first<PasskeyRow>();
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
  await env.UNIAUTH_DB.prepare('UPDATE passkeys SET counter = ?, backed_up = ?, last_used_at = ? WHERE id = ?')
    .bind(info.newCounter, info.credentialBackedUp ? 1 : 0, now(), row.id)
    .run();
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
export async function beginSecondFactor(env: Env, user: UserRow, first: Amr) {
  const own = (await env.UNIAUTH_DB.prepare(`SELECT ${PK} FROM passkeys WHERE user_id = ?`).bind(user.id).all<PasskeyRow>()).results;
  if (own.length === 0) throw new AppError('auth.errSecondFactorRequired');
  const options = await generateAuthenticationOptions({
    rpID: env.RP_ID,
    userVerification: 'required',
    allowCredentials: own.map((p) => ({ id: p.id, ...(transportsOf(p) ? { transports: transportsOf(p) } : {}) })),
  });
  return { challengeId: await putChallenge(env, { type: 'mfa', challenge: options.challenge, userId: user.id, first }), options };
}

export async function completeSecondFactor(
  env: Env,
  input: { challengeId: string; response: AuthenticationResponseJSON },
): Promise<{ user: UserRow; first: Amr }> {
  const c = await takeChallenge(env, input.challengeId, 'mfa'); // one try per challenge: a wrong answer means signing in again
  const { user } = await checkAssertion(env, input.response, c.challenge, env.SITE_ORIGIN, c.userId);
  return { user, first: c.first };
}
