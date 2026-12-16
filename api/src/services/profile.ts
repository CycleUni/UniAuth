/** Account center (docs/02-rpc-api.md §6.3): everything a signed-in person does to their own CycleUni account. */
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { z } from 'zod';
import type { Env } from '../env';
import { hashPassword, verifyPassword } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { DAY, MINUTE, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { resolveMailLang, type LangHint } from '../mail/locales';
import { MAIL_LANGS } from '../mail/types';
import type { AuthUser } from '../rpc/types';
import { audit } from './audit';
import { publishEvent } from './events';
import { issueMergeToken } from './merge';
import { verifyCredential, type Provider } from './idsignin';
import { assertNotLockedOut, clearFailures, keyLimit, recordFailure } from './limits';
import { loginWithPasskey, type Caller } from './passkeys';
import { refuseIfRestricted } from './sanctions';
import type { AuthSession } from './sessions';
import { deleteStudentIdObjects, schoolPurgeStatements, studentIdKeysOf } from './school-review';
import { isProduct } from './standing';
import { productsWithRoles, staffPurgeStatements } from './staff';
import { consumeToken, issueToken, voidTokens } from './tokens';
import { findById, findLiveByEmail, invalidateAllSessions, requireLiveUser, toAuthUser, type UserRow } from './users';

/** How fresh a sign-in must be for the sensitive operations marked ✔ in the design table. */
export const RECENT_WINDOW = 10 * MINUTE;

export function requireRecent(session: AuthSession): void {
  if (now() - session.authTime > RECENT_WINDOW) throw new AppError('auth.errRecentSignInRequired');
}

const AVATAR_HOSTS = new Set(['assets.unibooks.app']);
const RESERVED = new Set([
  'admin',
  'administrator',
  'root',
  'system',
  'support',
  'help',
  'account',
  'cycleuni',
  'unibooks',
  'unicou',
  'staff',
  'null',
  'undefined',
  'official',
]);

export const profilePatch = z
  .object({
    displayName: z.string().trim().min(1).max(50),
    givenName: z.string().trim().max(50).nullable(),
    familyName: z.string().trim().max(50).nullable(),
    locale: z.enum(MAIL_LANGS),
    avatarUrl: z
      .url()
      .max(500)
      .refine((u) => u.startsWith('https://') && AVATAR_HOSTS.has(new URL(u).host), 'host')
      .nullable(),
  })
  .partial();

export interface Identity {
  provider: string;
  email: string | null;
  schoolId: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

async function identitiesOf(env: Env, userId: string): Promise<Identity[]> {
  const { results } = await env.UNIAUTH_DB.prepare(
    'SELECT provider, email, school_id, created_at, last_used_at FROM user_identities WHERE user_id = ? ORDER BY created_at',
  )
    .bind(userId)
    .all<{ provider: string; email: string | null; school_id: string | null; created_at: number; last_used_at: number | null }>();
  return results.map((r) => ({
    provider: r.provider,
    email: r.email,
    schoolId: r.school_id,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }));
}

async function passkeyCount(env: Env, userId: string): Promise<number> {
  return (await env.UNIAUTH_DB.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').bind(userId).first<{ n: number }>())?.n ?? 0;
}

/** Sign-in methods the account has, counting each identity, the password and each passkey. */
async function methodCount(env: Env, user: UserRow): Promise<number> {
  return (await identitiesOf(env, user.id)).length + (user.password_hash ? 1 : 0) + (await passkeyCount(env, user.id));
}

export async function getMe(env: Env, userId: string): Promise<AuthUser & { identities: Identity[]; passkeys: number }> {
  const user = await requireLiveUser(env, userId);
  return { ...toAuthUser(user), identities: await identitiesOf(env, userId), passkeys: await passkeyCount(env, userId) };
}

export async function updateProfile(env: Env, userId: string, patch: z.infer<typeof profilePatch>): Promise<AuthUser> {
  await requireLiveUser(env, userId);
  const columns: Record<string, string> = {
    displayName: 'display_name',
    givenName: 'given_name',
    familyName: 'family_name',
    locale: 'locale',
    avatarUrl: 'avatar_url',
  };
  const sets: string[] = [];
  const binds: (string | null)[] = [];
  for (const [key, column] of Object.entries(columns)) {
    const value = (patch as Record<string, string | null | undefined>)[key];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    binds.push(value === '' ? null : value);
  }
  if (sets.length > 0) {
    await env.UNIAUTH_DB.prepare(`UPDATE users SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`)
      .bind(...binds, now(), userId)
      .run();
  }
  return toAuthUser((await findById(env, userId)) as UserRow);
}

/**
 * A product saves the person's language (RPC `setLocale`). One statement; `updated_at` is the `profileVersion` the other product's
 * mirror compares at its next `getStanding` / `checkSession` (docs/11 §7 step 4). No event and no `standing_version` bump: the locale is
 * not part of the standing. A deleted account is "not found".
 */
export async function setLocaleForProduct(
  env: Env,
  clientId: string,
  userId: string,
  locale: (typeof MAIL_LANGS)[number],
): Promise<{ locale: string; profileVersion: number }> {
  const at = now();
  const res = await env.UNIAUTH_DB.prepare('UPDATE users SET locale = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
    .bind(locale, at, userId)
    .run();
  if (res.meta.changes === 0) throw new AppError('common.errNotFound');
  await audit(env, { actorId: userId, actorKind: 'client', clientId, action: 'account.locale_changed', detail: { locale } });
  return { locale, profileVersion: at };
}

const usernameShape = /^[a-z0-9_]{3,20}$/;

export async function setUsername(env: Env, userId: string, raw: string | null): Promise<AuthUser> {
  const user = await requireLiveUser(env, userId);
  const username = raw === null ? null : raw.trim().replace(/^@/, '').toLowerCase();
  if (username !== null) {
    if (!usernameShape.test(username)) throw new AppError('common.errValidation', { username: 'format' });
    if (RESERVED.has(username)) throw new AppError('users.errUsernameReserved');
  }
  if (username === user.username) return toAuthUser(user);
  const changedAt = (
    await env.UNIAUTH_DB.prepare('SELECT username_changed_at AS t FROM users WHERE id = ?').bind(userId).first<{ t: number | null }>()
  )?.t;
  if (user.username !== null && changedAt) {
    const days = Number(
      (await env.UNIAUTH_DB.prepare("SELECT value FROM platform_settings WHERE key = 'username.cooldown_days'").first<{ value: string }>())
        ?.value ?? '30',
    );
    if (now() - changedAt < days * DAY) throw new AppError('users.errUsernameCooldown');
  }
  try {
    await env.UNIAUTH_DB.prepare('UPDATE users SET username = ?, username_changed_at = ?, updated_at = ? WHERE id = ?')
      .bind(username, now(), now(), userId)
      .run();
  } catch {
    throw new AppError('users.errUsernameTaken'); // the partial unique index
  }
  await audit(env, { actorId: userId, actorKind: 'user', action: 'account.username_changed' });
  return toAuthUser((await findById(env, userId)) as UserRow);
}

// ── sign-in methods ──

export async function linkProvider(
  env: Env,
  session: AuthSession,
  provider: Provider,
  credential: string,
  nonce: string | undefined,
  audiences: readonly string[],
): Promise<Identity[]> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  const v = await verifyCredential(provider, credential, nonce, audiences);
  const owner = await env.UNIAUTH_DB.prepare('SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?')
    .bind(provider, v.sub)
    .first<{ user_id: string }>();
  if (owner && owner.user_id !== user.id) {
    const other = await env.UNIAUTH_DB.prepare('SELECT passkey_required FROM users WHERE id = ?')
      .bind(owner.user_id)
      .first<{ passkey_required: number }>();
    if (other?.passkey_required === 1) throw new AppError('auth.errPasskeyNeeded');
    // The credential just proved the other account too: offer to fold it into this one (POST /me/merge).
    throw new AppError('auth.errIdentityTaken', undefined, { mergeToken: await issueMergeToken(env, user.id, owner.user_id) });
  }
  if (owner) return identitiesOf(env, user.id);
  const have = await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM user_identities WHERE user_id = ? AND provider = ?')
    .bind(user.id, provider)
    .first();
  if (have) throw new AppError('common.errConflict', { provider: 'already_linked' });
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(provider, v.sub, user.id, v.email, v.emailVerified ? 1 : 0, now(), now())
    .run();
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'identity.link', detail: { provider } });
  return identitiesOf(env, user.id);
}

export async function unlinkProvider(env: Env, session: AuthSession, provider: string): Promise<Identity[]> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  const mine = (await identitiesOf(env, user.id)).find((i) => i.provider === provider);
  if (!mine) throw new AppError('common.errNotFound');
  if ((await methodCount(env, user)) <= 1) throw new AppError('auth.errLastSignInMethod');
  await env.UNIAUTH_DB.prepare('DELETE FROM user_identities WHERE user_id = ? AND provider = ?').bind(user.id, provider).run();
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'identity.unlink', detail: { provider } });
  return identitiesOf(env, user.id);
}

/** End every other browser (and make products refuse their next refresh); this browser stays signed in. */
async function revokeOthers(env: Env, userId: string, keepSidHash: string): Promise<void> {
  const at = now();
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare('UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(at, userId),
    env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND sid_hash != ? AND revoked_at IS NULL').bind(
      at,
      userId,
      keepSidHash,
    ),
  ]);
}

/** Set a first password, or change it (the current one is required then). The person keeps this browser; every other is signed out. */
export async function setPassword(
  env: Env,
  session: AuthSession,
  input: { password: string; currentPassword?: string | undefined },
  hint?: LangHint,
): Promise<void> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  if (user.password_hash) {
    await verifyOwnPassword(env, user, input.currentPassword);
  }
  await env.UNIAUTH_DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .bind(await hashPassword(input.password), now(), user.id)
    .run();
  await revokeOthers(env, user.id, session.sidHash);
  await audit(env, {
    actorId: user.id,
    actorKind: 'user',
    action: user.password_hash ? 'account.password_changed' : 'account.password_set',
  });
  if (user.password_hash) await notify(env, user, 'passwordChanged', undefined, hint);
}

/**
 * Password change for a product that has already checked its own session is recent (the person is in front of it).
 * The current password is still required; every UniAuth session of the person ends.
 */
export async function changePasswordForProduct(
  env: Env,
  userId: string,
  input: { currentPassword: string; newPassword: string; locale?: string | undefined },
): Promise<void> {
  const user = await requireLiveUser(env, userId);
  if (!user.password_hash) throw new AppError('auth.errPasswordNotSet');
  await verifyOwnPassword(env, user, input.currentPassword);
  await env.UNIAUTH_DB.batch([
    // token_version: the products refuse every refresh token issued before the change.
    env.UNIAUTH_DB.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(
      await hashPassword(input.newPassword),
      now(),
      user.id,
    ),
    env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now(), user.id),
  ]);
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'account.password_changed', detail: { via: 'product' } });
  await notify(env, user, 'passwordChanged', undefined, { locale: input.locale });
}

export async function removePassword(env: Env, session: AuthSession, currentPassword: string | undefined): Promise<void> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  if (!user.password_hash) throw new AppError('auth.errPasswordNotSet');
  await verifyOwnPassword(env, user, currentPassword);
  if ((await methodCount(env, user)) <= 1) throw new AppError('auth.errLastSignInMethod');
  await env.UNIAUTH_DB.prepare('UPDATE users SET password_hash = NULL, updated_at = ? WHERE id = ?').bind(now(), user.id).run();
  await revokeOthers(env, user.id, session.sidHash);
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'account.password_removed' });
}

/** Password proof for the signed-in person: the same failure counter as sign-in, so this is no way around the lockout. */
async function verifyOwnPassword(env: Env, user: UserRow, password: string | undefined): Promise<void> {
  const failures = await assertNotLockedOut(env, user.email);
  const good = password !== undefined && user.password_hash !== null && (await verifyPassword(password, user.password_hash));
  if (!good) {
    await recordFailure(env, user.email);
    throw new AppError('auth.errInvalidCredentials');
  }
  if (failures > 0) await clearFailures(env, user.email);
}

/** Prove it is still them (password or the provider they signed up with) to make the session "recent" again. */
export async function reauthenticate(
  env: Env,
  session: AuthSession,
  proof: { type: 'password'; password: string } | { type: Provider; credential: string; nonce?: string | undefined },
  audiences: Record<Provider, readonly string[]>,
): Promise<void> {
  const user = await requireLiveUser(env, session.userId);
  await proveOwner(env, user, proof, audiences);
  await env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET auth_time = ? WHERE sid_hash = ?').bind(now(), session.sidHash).run();
}

type OwnerProof = { type: 'password'; password: string } | { type: Provider; credential: string; nonce?: string | undefined };

/**
 * The password (same lockout as sign-in) or a Google / Apple ID token of an identity already linked to this account. A token of
 * another account, or of none, is refused as wrong credentials; nothing is linked or created.
 */
async function proveOwner(env: Env, user: UserRow, proof: OwnerProof, audiences: Record<Provider, readonly string[]>): Promise<void> {
  if (proof.type === 'password') {
    await verifyOwnPassword(env, user, proof.password);
    return;
  }
  const v = await verifyCredential(proof.type, proof.credential, proof.nonce, audiences[proof.type]);
  const owner = await env.UNIAUTH_DB.prepare('SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?')
    .bind(proof.type, v.sub)
    .first<{ user_id: string }>();
  if (owner?.user_id !== user.id) throw new AppError('auth.errInvalidCredentials');
}

/** A product asks about one of its people: unknown or deleted is not found. */
async function productUser(env: Env, userId: string): Promise<UserRow> {
  const user = await findById(env, userId);
  if (!user || user.deleted_at !== null) throw new AppError('common.errNotFound');
  return user;
}

/** As [productUser], and a locked account is disabled. */
async function productAccount(env: Env, userId: string): Promise<UserRow> {
  const user = await productUser(env, userId);
  if (user.is_active !== 1) throw new AppError('auth.errAccountDisabled');
  return user;
}

/** RPC `getAuthState`: the account and its linked Google / Apple / school identities, for the product's "how I sign in" page. */
export async function authStateForProduct(
  env: Env,
  userId: string,
): Promise<{ user: AuthUser; identities: { provider: string; email: string | null; createdAt: number }[] }> {
  const user = await productAccount(env, userId);
  const identities = await identitiesOf(env, userId);
  return { user: toAuthUser(user), identities: identities.map((i) => ({ provider: i.provider, email: i.email, createdAt: i.createdAt })) };
}

type ReauthProof = OwnerProof | { type: 'passkey'; challengeId: string; response: AuthenticationResponseJSON; origin: string };

/**
 * RPC `reauthProof`: the product's own session is about to do something sensitive and the person proved again inside the product.
 * The same proof as `POST /me/reauth`, checked against this product's audiences, or one of the account's own passkeys. Restricted
 * and passkey-required accounts are refused as at sign-in. UniAuth's own sessions are not touched: the product records the new
 * time on its session.
 */
export async function reauthForProduct(
  env: Env,
  userId: string,
  proof: ReauthProof,
  audiences: Record<Provider, readonly string[]>,
  caller: Caller & { clientId: string },
): Promise<{ user: AuthUser }> {
  const user = await productUser(env, userId);
  await refuseIfRestricted(env, user);
  if (proof.type === 'passkey') {
    await loginWithPasskey(env, proof, { ...caller, origin: proof.origin }, user.id);
  } else {
    await proveOwner(env, user, proof, audiences);
    // A first factor alone does not confirm an account that requires a passkey.
    if (user.passkey_required === 1) throw new AppError('auth.errSecondFactorRequired');
  }
  await audit(env, {
    actorId: user.id,
    actorKind: 'user',
    clientId: caller.clientId,
    action: 'account.reauth',
    detail: { method: proof.type === 'password' ? 'pwd' : proof.type },
  });
  return { user: toAuthUser(user) };
}

/** Tell the address the account had (the queue being down never fails the action). */
async function notify(
  env: Env,
  user: UserRow,
  kind: 'emailChangeRequested' | 'emailChanged' | 'passwordChanged',
  detail?: string,
  hint?: LangHint,
): Promise<void> {
  try {
    await env.UNIAUTH_MAIL_QUEUE.send({
      type: 'security_notice',
      kind,
      to: user.email,
      name: user.display_name,
      lang: resolveMailLang(hint, user.locale),
      ...(detail ? { detail } : {}),
    });
  } catch (e) {
    console.error('security notice not queued', e instanceof Error ? e.message : 'unknown');
  }
}

/** a***@example.com: enough to recognise, not enough to hand someone else's address to whoever reads the mail. */
const mask = (email: string): string => email.replace(/^(.).*(@.*)$/, '$1***$2');

// ── e-mail change ──

export async function requestEmailChange(env: Env, session: AuthSession, rawEmail: string, hint?: LangHint): Promise<void> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  await keyLimit(env, `emailchange:${user.id}`);
  const email = normalizeEmail(rawEmail);
  if (email === user.email) throw new AppError('common.errValidation', { email: 'same' });
  const lang = resolveMailLang(hint, user.locale);
  if (await findLiveByEmail(env, email)) {
    // Not an error on the page (it would reveal who has an account); the address's owner is told instead.
    await env.UNIAUTH_MAIL_QUEUE.send({ type: 'account_exists', to: email, name: '', lang });
    return;
  }
  await voidTokens(env, 'email_change', user.id);
  const { id, token } = await issueToken(env, 'email_change', user.id, { email });
  await env.UNIAUTH_MAIL_QUEUE.send({
    type: 'account_link',
    kind: 'emailChange',
    to: email,
    name: user.display_name,
    lang,
    path: `/account/confirm-email?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`,
  });
  await notify(env, user, 'emailChangeRequested', mask(email), hint);
}

/** The link in the new mailbox. Opening it proves that mailbox, so the new address is confirmed straight away. */
export async function confirmEmailChange(env: Env, input: { id: string; token: string }, hint?: LangHint): Promise<void> {
  const spent = await consumeToken(env, 'email_change', input.id, input.token);
  const email = spent?.payload.email;
  if (!spent || !email) throw new AppError('auth.errTokenInvalid');
  const user = await findById(env, spent.userId);
  if (!user || user.deleted_at !== null) throw new AppError('auth.errTokenInvalid');
  if (await findLiveByEmail(env, email)) throw new AppError('users.errEmailTaken');
  try {
    await env.UNIAUTH_DB.prepare('UPDATE users SET email = ?, email_verified_at = ?, updated_at = ? WHERE id = ?')
      .bind(email, now(), now(), user.id)
      .run();
  } catch {
    throw new AppError('users.errEmailTaken');
  }
  await invalidateAllSessions(env, user.id); // the sign-in identifier changed: everyone signs in again
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'account.email_changed' });
  await notify(env, user, 'emailChanged', mask(email), hint); // `user` still holds the old address
}

// ── devices, products, consents ──

export async function listSessions(env: Env, session: AuthSession) {
  const { results } = await env.UNIAUTH_DB.prepare(
    'SELECT sid_hash, user_agent, device_label, auth_time, created_at, last_seen_at FROM auth_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC',
  )
    .bind(session.userId, now())
    .all<{
      sid_hash: string;
      user_agent: string | null;
      device_label: string | null;
      auth_time: number;
      created_at: number;
      last_seen_at: number;
    }>();
  return results.map((r) => ({
    id: r.sid_hash.slice(0, 24),
    current: r.sid_hash === session.sidHash,
    label: r.device_label ?? r.user_agent,
    signedInAt: r.auth_time,
    lastSeenAt: r.last_seen_at,
  }));
}

export async function revokeSessionById(env: Env, session: AuthSession, id: string): Promise<void> {
  const row = await env.UNIAUTH_DB.prepare(
    'SELECT sid_hash FROM auth_sessions WHERE user_id = ? AND substr(sid_hash, 1, 24) = ? AND revoked_at IS NULL',
  )
    .bind(session.userId, id)
    .first<{ sid_hash: string }>();
  if (!row) throw new AppError('common.errNotFound');
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE sid_hash = ?').bind(now(), row.sid_hash),
    env.UNIAUTH_DB.prepare('UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(now(), session.userId),
  ]);
}

export async function listProducts(env: Env, userId: string) {
  const { results } = await env.UNIAUTH_DB.prepare(
    'SELECT p.client_id, c.name, p.first_seen_at, p.last_seen_at FROM user_products p JOIN clients c ON c.id = p.client_id WHERE p.user_id = ? ORDER BY p.first_seen_at',
  )
    .bind(userId)
    .all<{ client_id: string; name: string; first_seen_at: number; last_seen_at: number }>();
  return results.map((r) => ({ clientId: r.client_id, name: r.name, firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at }));
}

export async function listConsents(env: Env, userId: string) {
  const { results } = await env.UNIAUTH_DB.prepare(
    'SELECT document, version, accepted_at FROM user_consents WHERE user_id = ? ORDER BY accepted_at DESC',
  )
    .bind(userId)
    .all<{ document: string; version: string; accepted_at: number }>();
  return results.map((r) => ({ document: r.document, version: r.version, acceptedAt: r.accepted_at }));
}

// ── deletion ──

/**
 * Soft delete (docs/01-schema.md): the row stays so products' foreign keys still point somewhere, but the address, username,
 * name, avatar and every sign-in method are released. Products learn through `account.deleted` and anonymise their side.
 *
 * Gone with the account (docs/14 §4): sessions (deleted, not just revoked: they hold the IP hash, user agent and the school),
 * the consents and the list of products used. Kept on purpose: `account_sanctions` (safety and anti-evasion: kind, reason code, dates, appeal link; the free text
 * `internal_note` / `public_note` is cleared and a still-open one is closed with `lift_reason = 'account_deleted'`, so the 2-year purge applies) and `audit_events` (ids only, deleted by the 365-day cleanup). The `users` row keeps `locale`,
 * `created_at`, `last_login_at` (set to the deletion time when never signed in) and `activated_at`: none identifies anyone;
 * the stale-account cleanup also skips `deleted_at IS NOT NULL`, so a deleted row is never picked up.
 */
export async function deleteAccount(env: Env, session: AuthSession): Promise<void> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  const at = now();
  const id = user.id;
  const photoKeys = await studentIdKeysOf(env, id);
  const staffProducts = await productsWithRoles(env, id);
  // Read before the batch removes the rows: they decide who hears `account.deleted`.
  const used = (
    await env.UNIAUTH_DB.prepare('SELECT client_id FROM user_products WHERE user_id = ?').bind(id).all<{ client_id: string }>()
  ).results
    .map((r) => r.client_id)
    .filter(isProduct);
  await env.UNIAUTH_DB.batch([
    // Staff roles never outlive the account (docs/07-admin-roles.md).
    ...staffPurgeStatements(env, id),
    // School data goes with the account: the campus address and the student number are released (docs/06-school-verification.md §5).
    ...schoolPurgeStatements(env, id),
    env.UNIAUTH_DB.prepare(
      "UPDATE users SET school_prompted_at = NULL, email = ?, email_verified_at = NULL, password_hash = NULL, username = NULL, display_name = 'Deleted user', given_name = NULL, family_name = NULL, avatar_url = NULL, passkey_required = 0, is_active = 0, lock_reason = NULL, token_version = token_version + 1, deleted_at = ?, last_login_at = COALESCE(last_login_at, ?), updated_at = ? WHERE id = ?",
    ).bind(`deleted-${id}@deleted.invalid`, at, at, at, id),
    // Sanctions stay (anti-evasion) but lose their free text, and any still open is closed: nothing is "in force" on a deleted account.
    // No event: `account.deleted` below already tells products, and the users UPDATE above bumps standing_version once.
    env.UNIAUTH_DB.prepare('UPDATE account_sanctions SET internal_note = NULL, public_note = NULL WHERE user_id = ?').bind(id),
    env.UNIAUTH_DB.prepare(
      "UPDATE account_sanctions SET lifted_at = ?, lift_reason = 'account_deleted' WHERE user_id = ? AND lifted_at IS NULL",
    ).bind(at, id),
    env.UNIAUTH_DB.prepare('DELETE FROM user_identities WHERE user_id = ?').bind(id),
    env.UNIAUTH_DB.prepare('DELETE FROM passkeys WHERE user_id = ?').bind(id),
    env.UNIAUTH_DB.prepare('DELETE FROM one_time_tokens WHERE user_id = ?').bind(id),
    env.UNIAUTH_DB.prepare('DELETE FROM auth_sessions WHERE user_id = ?').bind(id),
    env.UNIAUTH_DB.prepare('DELETE FROM user_consents WHERE user_id = ?').bind(id),
    env.UNIAUTH_DB.prepare('DELETE FROM user_products WHERE user_id = ?').bind(id),
  ]);
  await deleteStudentIdObjects(env, id, photoKeys);
  await audit(env, { actorId: id, actorKind: 'user', action: 'account.deleted' });
  await publishEvent(env, { type: 'account.deleted', userId: id }, { recipients: used });
  for (const product of staffProducts) await publishEvent(env, { type: 'staff.changed', userId: id, product });
}
