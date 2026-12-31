/** Account center (docs/02-rpc-api.md §6.3): everything a signed-in person does to their own CycleUni account. */
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import * as z from 'zod';
import { and, asc, count, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import {
  accountSanctions,
  authSessions,
  clients,
  createDb,
  firstRow,
  isUnique,
  oneTimeTokens,
  outer,
  passkeys,
  platformSettings,
  runBatch,
  type Statement,
  userConsents,
  userIdentities,
  userProducts,
  users,
  writtenRows,
} from '../db';
import type { Env } from '../env';
import { hashPassword, verifyPassword } from '../lib/crypto';
import { staffSignInEnforced } from '../lib/environment';
import type { Amr } from '../rpc/types';
import { AppError } from '../lib/errors';
import { displayNameFrom } from '../lib/names';
import { DAY, MINUTE, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { resolveMailLang, type LangHint } from '../mail/locales';
import { MAIL_LANGS } from '../mail/types';
import type { AuthUser } from '../rpc/types';
import { audit, auditStatement } from './audit';
import { notifyIdentityLinked } from './notices';
import { AVATAR_VISIBILITIES, STORED_VISIBILITY } from '../lib/avatar';
import { eventIntent, publishEvent } from './events';
import { issueMergeToken } from './merge';
import { verifyCredential, type Provider } from './idsignin';
import { assertNotLockedOut, clearFailures, keyLimit, mayNotifyExists, recordFailure, SIGNED_IN } from './limits';
import { loginWithPasskey, passkeyDraft, passkeysStatement, toPasskey, type Caller } from './passkeys';
import { refuseIfRestricted } from './sanctions';
import type { AuthSession } from './sessions';
import { deleteStudentIdObjects, schoolPurgeStatements, studentIdKeysOf } from './school-review';
import { isProduct } from './standing';
import { proveAtSchool } from './sso';
import { endPasswordSessionsStatement, holdsStaffRole, needsSecondStep, productsWithRoles, staffPurgeStatements } from './staff';
import { consumeToken, issueToken, voidTokens } from './tokens';
import {
  findById,
  findByIdStatement,
  findLiveByEmail,
  refreshFromProvider,
  requireLive,
  requireLiveUser,
  toAuthUser,
  userColumns,
  type UserRow,
} from './users';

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
    avatarVisibility: z.enum(AVATAR_VISIBILITIES),
  })
  .partial();

export interface Identity {
  provider: string;
  email: string | null;
  schoolId: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  /** `GET /me/overview` only: a school account whose password this site can check. */
  schoolPassword?: boolean;
}

const identitiesStatement = (env: Env, userId: string) =>
  createDb(env.UNIAUTH_DB)
    .select({
      provider: userIdentities.provider,
      email: userIdentities.email,
      schoolId: userIdentities.schoolId,
      createdAt: userIdentities.createdAt,
      lastUsedAt: userIdentities.lastUsedAt,
      // A school account whose password this site can check: the account page asks for it where it asks for a password.
      schoolPassword: sql<boolean>`EXISTS (SELECT 1 FROM school_sso s JOIN schools c ON c.id = s.school_id
        WHERE s.school_id = ${outer(userIdentities.schoolId)} AND s.enabled = 1 AND s.way = 'password' AND c.is_active = 1)`,
    })
    .from(userIdentities)
    .where(eq(userIdentities.userId, userId))
    .orderBy(asc(userIdentities.createdAt));

const identitiesOf = async (env: Env, userId: string): Promise<Identity[]> => await identitiesStatement(env, userId);

async function passkeyCount(env: Env, userId: string): Promise<number> {
  const [row] = await createDb(env.UNIAUTH_DB).select({ n: count() }).from(passkeys).where(eq(passkeys.userId, userId));
  return row?.n ?? 0;
}

/** Sign-in methods the account has, counting each identity, the password and each passkey. */
async function methodCount(env: Env, user: UserRow): Promise<number> {
  return (await identitiesOf(env, user.id)).length + (user.password_hash ? 1 : 0) + (await passkeyCount(env, user.id));
}

/** All of `GET /me` as columns of the person's `users` row: the route reads them with its session. Read the row with `toMe`. */
export const meColumns = {
  ...userColumns,
  identities: sql<string>`(SELECT COALESCE(json_agg(json_build_object('provider', i.provider, 'email', i.email, 'schoolId', i.school_id,
    'createdAt', i.created_at, 'lastUsedAt', i.last_used_at) ORDER BY i.created_at), '[]')::text
    FROM user_identities i WHERE i.user_id = ${outer(users.id)})`,
  passkeys: sql<number>`(SELECT COUNT(*) FROM passkeys pk WHERE pk.user_id = ${outer(users.id)})::int`,
};
export type MeRow = UserRow & { identities: string; passkeys: number };

type Me = AuthUser & { identities: Identity[]; passkeys: number };

const meView = (user: UserRow, identities: Identity[], passkeys: number): Me => ({
  ...toAuthUser(user),
  identities,
  passkeys,
});

export const toMe = (row: MeRow): Me => meView(row, JSON.parse(row.identities) as Identity[], row.passkeys);

/** The account page's lists in one statement (`GET /me/overview`); the school part is read apart by the route. */
export async function getOverview(env: Env, session: AuthSession) {
  const [[user], identities, passkeyRows, sessionRows, productRows] = await runBatch(createDb(env.UNIAUTH_DB), [
    findByIdStatement(env, session.userId),
    identitiesStatement(env, session.userId),
    passkeysStatement(env, session.userId),
    sessionsStatement(env, session.userId),
    productsStatement(env, session.userId),
  ]);
  return {
    me: meView(requireLive(user), identities, passkeyRows.length),
    passkeys: passkeyRows.map((r) => toPasskey(env, r)),
    sessions: toSessions(sessionRows, session),
    products: productRows,
  };
}

export async function updateProfile(env: Env, userId: string, patch: z.infer<typeof profilePatch>): Promise<AuthUser> {
  const user = await requireLiveUser(env, userId);
  const keys = ['displayName', 'givenName', 'familyName', 'locale', 'avatarUrl'] as const;
  const set: Partial<Record<(typeof keys)[number], string | null>> & { showAvatar?: number } = {};
  for (const key of keys) {
    const value = (patch as Record<string, string | null | undefined>)[key];
    if (value !== undefined) set[key] = value === '' ? null : value;
  }
  if (patch.avatarVisibility !== undefined) set.showAvatar = STORED_VISIBILITY[patch.avatarVisibility];
  // The shown name follows the parts, so one a client composed or remembered cannot win; it counts only when both parts end up empty.
  if ('displayName' in set || 'givenName' in set || 'familyName' in set) {
    const part = (key: 'givenName' | 'familyName', stored: string | null) => (key in set ? set[key] : stored);
    const shown = displayNameFrom(part('givenName', user.given_name), part('familyName', user.family_name));
    if (shown) set.displayName = shown;
  }
  if (Object.keys(set).length > 0) {
    const db = createDb(env.UNIAUTH_DB);
    const update = db
      .update(users)
      .set({ ...(set as Partial<typeof users.$inferInsert>), updatedAt: now() })
      .where(eq(users.id, userId));
    if (set.showAvatar === undefined || set.showAvatar === user.show_avatar) await update;
    else {
      // The products show the picture from their own copy: one that is no longer for everyone must not wait for the person's next visit.
      const draft = { type: 'profile.changed', userId } as const;
      const intent = eventIntent(env, draft);
      await runBatch(db, [update, ...intent.statements]);
      await publishEvent(env, draft, { intent });
    }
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
  const res = await createDb(env.UNIAUTH_DB)
    .update(users)
    .set({ locale, updatedAt: at })
    .where(and(eq(users.id, userId), isNull(users.deletedAt)));
  if (writtenRows(res) === 0) throw new AppError('common.errNotFound');
  await audit(env, { actorId: userId, actorKind: 'client', clientId, action: 'account.locale_changed', detail: { locale } });
  return { locale, profileVersion: at };
}

const usernameShape = /^[a-z0-9_]{3,20}$/;

async function applyUsername(env: Env, user: UserRow, raw: string | null, clientId?: string): Promise<AuthUser> {
  const userId = user.id;
  const username = raw === null ? null : raw.trim().replace(/^@/, '').toLowerCase();
  if (username !== null) {
    if (!usernameShape.test(username)) throw new AppError('common.errValidation', { username: 'format' });
    if (RESERVED.has(username)) throw new AppError('users.errUsernameReserved');
  }
  if (username === user.username) return toAuthUser(user);
  const db = createDb(env.UNIAUTH_DB);
  if (user.username !== null) {
    const changedAt = (await db.select({ t: users.usernameChangedAt }).from(users).where(eq(users.id, userId)).then(firstRow))?.t;
    if (changedAt) {
      const setting = await db
        .select({ value: platformSettings.value })
        .from(platformSettings)
        .where(eq(platformSettings.key, 'username.cooldown_days'))
        .then(firstRow);
      const days = Number(setting?.value ?? '30');
      if (now() - changedAt < days * DAY) throw new AppError('users.errUsernameCooldown');
    }
  }
  const at = now();
  let updated: UserRow | undefined;
  try {
    [updated] = await db
      .update(users)
      .set({ username, usernameChangedAt: at, updatedAt: at })
      .where(eq(users.id, userId))
      .returning(userColumns);
  } catch {
    throw new AppError('users.errUsernameTaken'); // the partial unique index
  }
  await audit(env, {
    actorId: userId,
    actorKind: clientId === undefined ? 'user' : 'client',
    ...(clientId === undefined ? {} : { clientId }),
    action: 'account.username_changed',
  });
  return toAuthUser(updated ?? { ...user, username, updated_at: at });
}

export async function setUsername(env: Env, userId: string, raw: string | null, clientId?: string): Promise<AuthUser> {
  return applyUsername(env, await requireLiveUser(env, userId), raw, clientId);
}

/**
 * The first username of an account, typed inside a product: allowed only while the account has none (changing or clearing one
 * stays the account centre's, with its cooldown). Same shape, reserved-name and uniqueness rules as `setUsername`.
 * An account that already has a username: `common.errConflict`; unknown or deleted: `common.errNotFound`.
 */
export async function setInitialUsernameForProduct(
  env: Env,
  clientId: string,
  userId: string,
  raw: string,
): Promise<{ username: string; profileVersion: number }> {
  const user = await findById(env, userId);
  if (!user || user.deleted_at !== null) throw new AppError('common.errNotFound');
  if (user.username !== null) throw new AppError('common.errConflict');
  if (user.is_active !== 1) throw new AppError('auth.errAccountDisabled');
  const au = await applyUsername(env, user, raw, clientId);
  return { username: au.username as string, profileVersion: au.profileVersion };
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
  const user = await requireLinkableUser(env, session.userId);
  const v = await verifyCredential(provider, credential, nonce, audiences);
  const profile = { ...v, avatarUrl: v.picture };
  const db = createDb(env.UNIAUTH_DB);
  const owner = await identityOwner(env, provider, v.sub);
  if (owner && owner.user_id !== user.id) {
    const other = await db
      .select({ passkey_required: users.passkeyRequired })
      .from(users)
      .where(eq(users.id, owner.user_id))
      .then(firstRow);
    if (other?.passkey_required === 1) throw new AppError('auth.errPasskeyNeeded');
    // The credential just proved the other account too: offer to fold it into this one (POST /me/merge).
    throw new AppError('auth.errIdentityTaken', undefined, { mergeToken: await issueMergeToken(env, user.id, owner.user_id) });
  }
  if (owner) {
    await refreshFromProvider(env, user, profile);
    return identitiesOf(env, user.id);
  }
  await addIdentity(env, user, { provider, subject: v.sub, email: v.email, emailVerified: v.emailVerified }, profile);
  return identitiesOf(env, user.id);
}

/** Who may get a new sign-in method: a live account whose address is confirmed. */
export async function requireLinkableUser(env: Env, userId: string): Promise<UserRow> {
  const user = await requireLiveUser(env, userId);
  if (user.email_verified_at === null) throw new AppError('auth.errEmailUnverified');
  return user;
}

export interface NewIdentity {
  provider: Provider | 'sso';
  subject: string;
  /** A school identity's school. */
  schoolId?: string | undefined;
  email: string | null;
  emailVerified: boolean;
  /** A school identity checked by password: the account name it was checked with. */
  schoolAccount?: string | undefined;
}

/**
 * Add a proven identity to a signed-in account, with everything that goes with it: what a Google, Apple or school link does once
 * the provider's answer is checked. The caller has looked that nobody else holds it; two answers at the same time are settled here.
 */
export async function addIdentity(
  env: Env,
  user: UserRow,
  identity: NewIdentity,
  profile: Parameters<typeof refreshFromProvider>[2],
): Promise<void> {
  const { provider, subject, schoolId } = identity;
  const db = createDb(env.UNIAUTH_DB);
  const have = await db
    .select({ subject: userIdentities.subject })
    .from(userIdentities)
    .where(and(eq(userIdentities.userId, user.id), eq(userIdentities.provider, provider)))
    .then(firstRow);
  if (have?.subject === subject) return; // the other answer got here first
  if (have) throw new AppError('common.errConflict', { provider: 'already_linked' });
  const at = now();
  // As with a first passkey (services/passkeys.ts): it may wake a staff member's powers, so the products are told.
  const staffIntent = (await holdsStaffRole(env, user.id)) ? eventIntent(env, passkeyDraft(user.id)) : null;
  try {
    await runBatch(db, [
      db.insert(userIdentities).values({
        provider,
        subject,
        userId: user.id,
        schoolId: schoolId ?? null,
        email: identity.email,
        emailVerified: identity.emailVerified ? 1 : 0,
        schoolAccount: identity.schoolAccount ?? null,
        createdAt: at,
        lastUsedAt: at,
      }),
      endPasswordSessionsStatement(env, user.id, at, 'first_method'),
      ...(staffIntent?.statements ?? []),
    ]);
  } catch (e) {
    if (!isUnique(e)) throw e;
    // Somebody else's answer was written in between; nothing of this batch stayed.
    const owner = await identityOwner(env, provider, subject);
    if (owner?.user_id === user.id) return;
    if (owner) throw new AppError('auth.errIdentityTaken');
    throw new AppError('common.errConflict', { provider: 'already_linked' });
  }
  if (staffIntent) await publishEvent(env, passkeyDraft(user.id), { intent: staffIntent });
  const refreshed = await refreshFromProvider(env, user, profile);
  await audit(env, {
    actorId: user.id,
    actorKind: 'user',
    action: 'identity.link',
    detail: { provider, ...(schoolId ? { schoolId } : {}) },
  });
  await notifyIdentityLinked(env, refreshed, schoolId ? { schoolId } : provider === 'google' ? 'Google' : 'Apple');
}

/** Google serves profile pictures from googleusercontent.com (lh3.…). */
function isGoogleAvatar(url: string | null): url is string {
  return url !== null && URL.canParse(url) && /(^|\.)googleusercontent\.com$/.test(new URL(url).hostname);
}

export async function unlinkProvider(env: Env, session: AuthSession, provider: string): Promise<Identity[]> {
  requireRecent(session);
  const user = await requireLiveUser(env, session.userId);
  const mine = (await identitiesOf(env, user.id)).find((i) => i.provider === provider);
  if (!mine) throw new AppError('common.errNotFound');
  if ((await methodCount(env, user)) <= 1) throw new AppError('auth.errLastSignInMethod');
  // Production: a method besides the password is what makes staff powers count (docs/07 §7.1): the last one stays.
  if (staffSignInEnforced(env) && (await methodCount(env, { ...user, password_hash: null })) <= 1 && (await holdsStaffRole(env, user.id))) {
    throw new AppError('auth.errStaffPasskeyRequired');
  }
  const db = createDb(env.UNIAUTH_DB);
  await runBatch(db, [
    db.delete(userIdentities).where(and(eq(userIdentities.userId, user.id), sql`${userIdentities.provider} = ${provider}`)),
    // The picture came with the Google account and goes with it; one from anywhere else stays.
    ...(provider === 'google' && isGoogleAvatar(user.avatar_url)
      ? [
          db
            .update(users)
            .set({ avatarUrl: null, updatedAt: now() })
            .where(and(eq(users.id, user.id), eq(users.avatarUrl, user.avatar_url))),
        ]
      : []),
  ]);
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'identity.unlink', detail: { provider } });
  return identitiesOf(env, user.id);
}

/**
 * Change how the account signs in and, in the same batch, end its browsers (and make products refuse their next refresh) and write the
 * audit row: a new password never exists beside the sessions it should have ended. `keepSidHash`: this browser stays signed in.
 */
async function changeAndRevoke(
  env: Env,
  userId: string,
  change: Partial<typeof users.$inferInsert>,
  action: string,
  keepSidHash?: string,
): Promise<void> {
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const audited = await auditStatement(env, { actorId: userId, actorKind: 'user', action });
  await runBatch(db, [
    db
      .update(users)
      .set({ ...change, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: at })
      .where(eq(users.id, userId)),
    db
      .update(authSessions)
      .set({ revokedAt: at })
      .where(
        and(
          eq(authSessions.userId, userId),
          keepSidHash === undefined ? undefined : ne(authSessions.sidHash, keepSidHash),
          isNull(authSessions.revokedAt),
        ),
      ),
    audited.statement,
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
  await changeAndRevoke(
    env,
    user.id,
    { passwordHash: await hashPassword(input.password) },
    user.password_hash ? 'account.password_changed' : 'account.password_set',
    session.sidHash,
  );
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
  const db = createDb(env.UNIAUTH_DB);
  const passwordHash = await hashPassword(input.newPassword);
  await runBatch(db, [
    // token_version: the products refuse every refresh token issued before the change.
    db
      .update(users)
      .set({ passwordHash, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: now() })
      .where(eq(users.id, user.id)),
    db
      .update(authSessions)
      .set({ revokedAt: now() })
      .where(and(eq(authSessions.userId, user.id), isNull(authSessions.revokedAt))),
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
  await changeAndRevoke(env, user.id, { passwordHash: null }, 'account.password_removed', session.sidHash);
}

/** Password proof for the signed-in person: its own place in the sign-in failure counter, so this is no way around the lockout. */
async function verifyOwnPassword(env: Env, user: UserRow, password: string | undefined): Promise<void> {
  const failures = await assertNotLockedOut(env, user.email, SIGNED_IN);
  const good = password !== undefined && user.password_hash !== null && (await verifyPassword(password, user.password_hash));
  if (!good) {
    await recordFailure(env, user.email, SIGNED_IN);
    throw new AppError('auth.errInvalidCredentials');
  }
  if (failures > 0) await clearFailures(env, user.email);
}

/**
 * Prove it is still them (password or the provider they signed up with) to make the session "recent" again. The staff console's
 * step-up reads the same time (middleware/admin.ts requireRecentAuth), so in production a staff member's password does not renew it here
 * either (see `stepUpStaff`): they sign in again instead.
 */
export async function reauthenticate(
  env: Env,
  session: AuthSession,
  proof: OwnerProof,
  audiences: Record<Provider, readonly string[]>,
): Promise<void> {
  const user = await requireLiveUser(env, session.userId);
  if (proof.type === 'password' && staffSignInEnforced(env) && (await holdsStaffRole(env, user.id)))
    throw new AppError('auth.errSecondFactorRequired');
  await proveOwner(env, user, proof, audiences);
  await markRecent(env, session);
}

/**
 * The staff console's step-up (`POST /admin/reauth`): a passkey of the person's own, or the same proofs as `reauthenticate`. In
 * production a password does not refresh a staff session: it never carries staff powers (docs/07 §7.1), so it confirms no sensitive step.
 */
export async function stepUpStaff(
  env: Env,
  session: AuthSession,
  proof: OwnerProof | { type: 'passkey'; challengeId: string; response: AuthenticationResponseJSON },
  audiences: Record<Provider, readonly string[]>,
): Promise<void> {
  const user = await requireLiveUser(env, session.userId);
  if (proof.type === 'passkey') {
    await loginWithPasskey(env, proof, {}, user.id);
  } else {
    if (proof.type === 'password' && staffSignInEnforced(env)) throw new AppError('auth.errSecondFactorRequired');
    await proveOwner(env, user, proof, audiences);
  }
  await markRecent(env, session);
  await audit(env, {
    actorId: user.id,
    actorKind: 'admin',
    action: 'admin.step_up',
    detail: { method: proof.type === 'password' ? 'pwd' : proof.type },
  });
}

const markRecent = (env: Env, session: AuthSession) =>
  createDb(env.UNIAUTH_DB).update(authSessions).set({ authTime: now() }).where(eq(authSessions.sidHash, session.sidHash));

type OwnerProof = { type: 'password'; password: string } | { type: Provider; credential: string; nonce?: string | undefined };

/**
 * The password (same lockout as sign-in) or a Google / Apple ID token of an identity already linked to this account. A token of
 * another account, or of none, is refused as wrong credentials; nothing is linked or created. A person with no password here but a
 * school account whose password can be checked proves it with that one. Answers what the proof counts as at sign-in.
 */
async function proveOwner(env: Env, user: UserRow, proof: OwnerProof, audiences: Record<Provider, readonly string[]>): Promise<Amr> {
  if (proof.type === 'password') {
    if (user.password_hash) {
      await verifyOwnPassword(env, user, proof.password);
      return 'pwd';
    }
    await verifySchoolPassword(env, user, proof.password);
    return 'sso';
  }
  const v = await verifyCredential(proof.type, proof.credential, proof.nonce, audiences[proof.type]);
  const owner = await identityOwner(env, proof.type, v.sub);
  if (owner?.user_id !== user.id) throw new AppError('auth.errInvalidCredentials');
  return proof.type;
}

/** `verifyOwnPassword` asked of the school: the same place in the failure counter. */
async function verifySchoolPassword(env: Env, user: UserRow, password: string): Promise<void> {
  const failures = await assertNotLockedOut(env, user.email, SIGNED_IN);
  if (!(await proveAtSchool(env, user.id, password))) {
    await recordFailure(env, user.email, SIGNED_IN);
    throw new AppError('auth.errInvalidCredentials');
  }
  if (failures > 0) await clearFailures(env, user.email);
}

export const identityOwner = async (env: Env, provider: Provider | 'sso', subject: string) =>
  await createDb(env.UNIAUTH_DB)
    .select({ user_id: userIdentities.userId })
    .from(userIdentities)
    .where(and(eq(userIdentities.provider, provider), eq(userIdentities.subject, subject)))
    .then(firstRow);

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
  let method: Amr | 'passkey' = 'passkey';
  if (proof.type === 'passkey') {
    await loginWithPasskey(env, proof, { ...caller, origin: proof.origin }, user.id);
  } else {
    method = await proveOwner(env, user, proof, audiences);
    // A first factor alone does not confirm an account that requires a passkey.
    if (await needsSecondStep(env, user, method)) throw new AppError('auth.errSecondFactorRequired');
  }
  await audit(env, {
    actorId: user.id,
    actorKind: 'user',
    clientId: caller.clientId,
    action: 'account.reauth',
    detail: { method },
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
  const owner = await findLiveByEmail(env, email);
  if (owner) {
    // Not an error on the page (it would reveal who has an account); the address's owner is told instead, in the owner's
    // stored language: the applicant's language must not decide a mail to someone else.
    if (await mayNotifyExists(env, email))
      await env.UNIAUTH_MAIL_QUEUE.send({ type: 'account_exists', to: email, name: '', lang: resolveMailLang(hint, owner.locale) });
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
    // The sign-in identifier changed: everyone signs in again.
    await changeAndRevoke(env, user.id, { email, emailVerifiedAt: now() }, 'account.email_changed');
  } catch (e) {
    if (isUnique(e)) throw new AppError('users.errEmailTaken');
    throw e;
  }
  await notify(env, user, 'emailChanged', mask(email), hint); // `user` still holds the old address
}

// ── devices, products, consents ──

function sessionsStatement(env: Env, userId: string) {
  const a = authSessions;
  return createDb(env.UNIAUTH_DB)
    .select({
      sid_hash: a.sidHash,
      user_agent: a.userAgent,
      device_label: a.deviceLabel,
      auth_time: a.authTime,
      created_at: a.createdAt,
      last_seen_at: a.lastSeenAt,
    })
    .from(a)
    .where(and(eq(a.userId, userId), isNull(a.revokedAt), gt(a.expiresAt, now())))
    .orderBy(desc(a.lastSeenAt));
}

const toSessions = (rows: Awaited<ReturnType<typeof sessionsStatement>>, session: AuthSession) =>
  rows.map((r) => ({
    id: r.sid_hash.slice(0, 24),
    current: r.sid_hash === session.sidHash,
    label: r.device_label ?? r.user_agent,
    signedInAt: r.auth_time,
    lastSeenAt: r.last_seen_at,
  }));

export async function revokeSessionById(env: Env, session: AuthSession, id: string): Promise<void> {
  const db = createDb(env.UNIAUTH_DB);
  const a = authSessions;
  const row = await db
    .select({ sid_hash: a.sidHash })
    .from(a)
    .where(and(eq(a.userId, session.userId), sql`substr(${a.sidHash}, 1, 24) = ${id}`, isNull(a.revokedAt)))
    .then(firstRow);
  if (!row) throw new AppError('common.errNotFound');
  await runBatch(db, [
    db.update(authSessions).set({ revokedAt: now() }).where(eq(authSessions.sidHash, row.sid_hash)),
    db
      .update(users)
      .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: now() })
      .where(eq(users.id, session.userId)),
  ]);
}

function productsStatement(env: Env, userId: string) {
  const p = userProducts;
  return createDb(env.UNIAUTH_DB)
    .select({ clientId: p.clientId, name: clients.name, firstSeenAt: p.firstSeenAt, lastSeenAt: p.lastSeenAt })
    .from(p)
    .innerJoin(clients, eq(clients.id, p.clientId))
    .where(eq(p.userId, userId))
    .orderBy(asc(p.firstSeenAt));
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
  const db = createDb(env.UNIAUTH_DB);
  // The events are written by this batch, so a Worker that dies right after the commit still tells the products: the drain sends them.
  // Who hears `account.deleted` is read from `user_products` inside the batch, just before it removes those rows.
  const deleted = eventIntent(env, { type: 'account.deleted', userId: id });
  const staffEvents = staffProducts.map((product) => ({ draft: { type: 'staff.changed', userId: id, product } as const }));
  const staffIntents = staffEvents.map((e) => eventIntent(env, e.draft));
  // The rows it removes are exactly the products the outbox rows were written for: nobody adds one in between (the lock below).
  const forgetProducts = db.delete(userProducts).where(eq(userProducts.userId, id)).returning({ client_id: userProducts.clientId });
  const statements: Statement[] = [
    // First: waits for a product sign-in that is adding its `user_products` row (its foreign key holds a KEY SHARE lock on the account)
    // and holds off later ones until the commit. The UPDATE below would not: it takes a weaker lock.
    db.select({ id: users.id }).from(users).where(eq(users.id, id)).for('update'),
    // Staff roles never outlive the account (docs/07-admin-roles.md).
    ...staffPurgeStatements(env, id),
    // School data goes with the account: the campus address and the student number are released (docs/06-school-verification.md §5).
    ...schoolPurgeStatements(env, id),
    db
      .update(users)
      .set({
        schoolPromptedAt: null,
        email: `deleted-${id}@deleted.invalid`,
        emailVerifiedAt: null,
        passwordHash: null,
        username: null,
        displayName: 'Deleted user',
        givenName: null,
        familyName: null,
        avatarUrl: null,
        passkeyRequired: 0,
        isActive: 0,
        lockReason: null,
        tokenVersion: sql`${users.tokenVersion} + 1`,
        deletedAt: at,
        lastLoginAt: sql`COALESCE(${users.lastLoginAt}, ${at})`,
        updatedAt: at,
      })
      .where(eq(users.id, id)),
    // Sanctions stay (anti-evasion) but lose their free text, and any still open is closed: nothing is "in force" on a deleted account.
    // No event: `account.deleted` below already tells products, and the users UPDATE above bumps standing_version once.
    db.update(accountSanctions).set({ internalNote: null, publicNote: null }).where(eq(accountSanctions.userId, id)),
    db
      .update(accountSanctions)
      .set({ liftedAt: at, liftReason: 'account_deleted' })
      .where(and(eq(accountSanctions.userId, id), isNull(accountSanctions.liftedAt))),
    db.delete(userIdentities).where(eq(userIdentities.userId, id)),
    db.delete(passkeys).where(eq(passkeys.userId, id)),
    db.delete(oneTimeTokens).where(eq(oneTimeTokens.userId, id)),
    db.delete(authSessions).where(eq(authSessions.userId, id)),
    db.delete(userConsents).where(eq(userConsents.userId, id)),
    ...deleted.statements,
    forgetProducts,
    ...staffIntents.flatMap((i) => i.statements),
  ];
  const results = await runBatch(db, statements);
  const used = (results[statements.indexOf(forgetProducts)] as { client_id: string }[]).map((r) => r.client_id).filter(isProduct);
  await deleteStudentIdObjects(env, id, photoKeys);
  await audit(env, { actorId: id, actorKind: 'user', action: 'account.deleted' });
  await publishEvent(env, { type: 'account.deleted', userId: id }, { recipients: used, intent: deleted });
  for (const [i, e] of staffEvents.entries()) await publishEvent(env, e.draft, { intent: staffIntents[i] as { id: string; at: number } });
}
