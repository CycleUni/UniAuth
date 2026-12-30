import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { authSessions, createDb, firstRow, oneTimeTokens, outer, passkeys, runBatch, userIdentities, userProducts, users } from '../db';
import type { Env } from '../env';
import { avatarFields } from '../lib/avatar';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { displayNameFrom, nameColumns } from '../lib/names';
import { chunk } from '../lib/validate';
import type { MailLang } from '../mail/types';
import type { AuthUser } from '../rpc/types';

export interface UserRow {
  id: string;
  email: string;
  email_verified_at: number | null;
  password_hash: string | null;
  username: string | null;
  display_name: string;
  given_name: string | null;
  family_name: string | null;
  avatar_url: string | null;
  show_avatar: number;
  locale: MailLang;
  is_active: number;
  passkey_required: number;
  token_version: number;
  updated_at: number;
  deleted_at: number | null;
}

/** The columns every UserRow read selects, under their SQL names (the shape the rest of the code reads). */
export const userColumns = {
  id: users.id,
  email: users.email,
  email_verified_at: users.emailVerifiedAt,
  password_hash: users.passwordHash,
  username: users.username,
  display_name: users.displayName,
  given_name: users.givenName,
  family_name: users.familyName,
  avatar_url: users.avatarUrl,
  show_avatar: users.showAvatar,
  locale: users.locale,
  is_active: users.isActive,
  passkey_required: users.passkeyRequired,
  token_version: users.tokenVersion,
  updated_at: users.updatedAt,
  deleted_at: users.deletedAt,
};

/** An account and the ids of the products it uses, oldest first (a JSON array), as columns of its `users` row. */
export const accountColumns = {
  ...userColumns,
  products: sql<string>`(SELECT COALESCE(json_agg(p.client_id ORDER BY p.first_seen_at), '[]')::text FROM user_products p WHERE p.user_id = ${outer(users.id)})`,
};
export type AccountRow = UserRow & { products: string };

export function toAuthUser(u: UserRow): AuthUser {
  return {
    id: u.id,
    email: u.email,
    emailVerified: u.email_verified_at !== null,
    username: u.username,
    displayName: u.display_name,
    givenName: u.given_name,
    familyName: u.family_name,
    ...avatarFields(u),
    locale: u.locale,
    tokenVersion: u.token_version,
    profileVersion: u.updated_at,
    hasPassword: u.password_hash !== null,
    passkeyRequired: u.passkey_required === 1,
  };
}

/** Live accounts only: a deleted row keeps its id for the products' foreign keys but is never "found" by e-mail. */
export async function findLiveByEmail(env: Env, email: string): Promise<UserRow | null> {
  const db = createDb(env.UNIAUTH_DB);
  return (
    (await db
      .select(userColumns)
      .from(users)
      .where(and(eq(users.email, email), isNull(users.deletedAt)))
      .then(firstRow)) ?? null
  );
}

/** The account read by id, for a `db.batch`; its result is the row or undefined. */
export function findByIdStatement(env: Env, id: string) {
  return createDb(env.UNIAUTH_DB).select(userColumns).from(users).where(eq(users.id, id));
}

export async function findById(env: Env, id: string): Promise<UserRow | null> {
  return (await findByIdStatement(env, id).then(firstRow)) ?? null;
}

export async function requireLiveUser(env: Env, id: string): Promise<UserRow> {
  return requireLive(await findById(env, id));
}

export function requireLive<T extends UserRow>(user: T | null | undefined): T {
  if (!user || user.deleted_at !== null) throw new AppError('auth.errSessionExpired');
  if (user.is_active !== 1) throw new AppError('auth.errAccountDisabled');
  return user;
}

/** The upsert behind `touchProduct`, for a `db.batch`; its row is `{ first_seen_at }`, and "new to the product" means it equals `at`. */
export function touchProductStatement(env: Env, userId: string, clientId: string, at: number) {
  return createDb(env.UNIAUTH_DB)
    .insert(userProducts)
    .values({ userId, clientId, firstSeenAt: at, lastSeenAt: at })
    .onConflictDoUpdate({ target: [userProducts.userId, userProducts.clientId], set: { lastSeenAt: sql`excluded.last_seen_at` } })
    .returning({ first_seen_at: userProducts.firstSeenAt });
}

export async function touchProduct(env: Env, userId: string, clientId: string, at: number): Promise<boolean> {
  const inserted = await touchProductStatement(env, userId, clientId, at).then(firstRow);
  return inserted?.first_seen_at === at;
}

/**
 * Backfill the product mark when a product proves it holds a live session for this person (checkSession ok):
 * accounts created before the mark existed, or mirrored without a product sign-in, would otherwise never hear
 * account.deleted/locked. Insert-only, so a refresh does not cost a write once the row exists.
 */
export async function ensureProduct(env: Env, userId: string, clientId: string, at: number): Promise<void> {
  await createDb(env.UNIAUTH_DB).insert(userProducts).values({ userId, clientId, firstSeenAt: at, lastSeenAt: at }).onConflictDoNothing();
}

export async function createUser(
  env: Env,
  u: {
    email: string;
    /** Used only when neither part is given (`nameColumns`). */
    displayName: string;
    givenName?: string | null;
    familyName?: string | null;
    passwordHash?: string | null;
    emailVerified: boolean;
    locale: MailLang;
    avatarUrl?: string | null;
  },
): Promise<UserRow> {
  const id = uuidv7();
  const at = Date.now();
  const names = nameColumns(u);
  const [row] = await createDb(env.UNIAUTH_DB)
    .insert(users)
    .values({
      id,
      email: u.email,
      emailVerifiedAt: u.emailVerified ? at : null,
      passwordHash: u.passwordHash ?? null,
      ...names,
      displayName: names.displayName ?? 'User',
      avatarUrl: u.avatarUrl ?? null,
      locale: u.locale,
      createdAt: at,
      updatedAt: at,
    })
    .returning(userColumns);
  return row as UserRow;
}

/**
 * What a provider's profile brings to an account it signs in to or is linked to, in one write:
 *  - given/family name (Google's given_name/family_name claims) where the account has none yet: accounts created before those claims
 *    were read, or linked after registering, show empty name fields in the account centre otherwise. A value the person typed
 *    themselves is never overwritten. The shown name follows the parts, also when only it was out of step with them.
 *  - the avatar, whenever the provider sends one that differs. Null (Apple and schools have none) leaves it as it is.
 * Returns the fresh row when a write happened, else the row as passed.
 */
export async function refreshFromProvider(
  env: Env,
  user: UserRow,
  profile: { givenName: string | null; familyName: string | null; avatarUrl: string | null },
): Promise<UserRow> {
  const set: Partial<typeof users.$inferInsert> = {};
  const sent = nameColumns(profile);
  if (!user.given_name?.trim() && sent.givenName) set.givenName = sent.givenName;
  if (!user.family_name?.trim() && sent.familyName) set.familyName = sent.familyName;
  const shown = displayNameFrom(set.givenName ?? user.given_name, set.familyName ?? user.family_name);
  if (shown && shown !== user.display_name) set.displayName = shown;
  if (profile.avatarUrl && profile.avatarUrl !== user.avatar_url) set.avatarUrl = profile.avatarUrl;
  if (Object.keys(set).length === 0) return user;
  await createDb(env.UNIAUTH_DB)
    .update(users)
    .set({ ...set, updatedAt: Date.now() })
    .where(eq(users.id, user.id));
  return (await findById(env, user.id)) as UserRow;
}

/** Sign every browser out of UniAuth and make every product refuse its next refresh: password change, takeover protection. */
export async function invalidateAllSessions(env: Env, userId: string): Promise<void> {
  const at = Date.now();
  const db = createDb(env.UNIAUTH_DB);
  await runBatch(db, [
    db
      .update(users)
      .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: at })
      .where(eq(users.id, userId)),
    db
      .update(authSessions)
      .set({ revokedAt: at })
      .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt))),
  ]);
}

/** The profile of the person claiming an unconfirmed account, replacing what the unconfirmed sign-up typed. */
export interface ClaimProfile {
  /** The whole name, used only when neither part is given (`nameColumns`); null when the provider shared none. */
  displayName: string | null;
  fallbackName: string;
  givenName?: string | null | undefined;
  familyName?: string | null | undefined;
  avatarUrl?: string | null | undefined;
}

/**
 * The mailbox of an account that was never confirmed has just been proven by someone (a verification link, a reset link, or a
 * provider / school that vouches for the address). Whatever was attached to the account before that moment was put there by
 * whoever registered the address first, so it all goes in ONE batch: the password (replaced, or removed when `password` is null),
 * every linked identity, every passkey and the passkey requirement, and every session. Nothing the pre-registrant planted survives.
 * With a `profile` (who the proof says this is) the typed name goes too. `keepSsoSubject` is the one identity that stays: the
 * school sign-in whose own confirmation mail (naming the school) is the proof.
 */
export async function claimUnverifiedAccount(
  env: Env,
  userId: string,
  password: { hash: string | null } | undefined,
  locale?: MailLang,
  profile?: ClaimProfile,
  keepSsoSubject?: string,
): Promise<void> {
  const at = Date.now();
  const db = createDb(env.UNIAUTH_DB);
  const names = nameColumns(profile ?? {});
  await runBatch(db, [
    db
      .update(users)
      .set({
        emailVerifiedAt: sql`COALESCE(${users.emailVerifiedAt}, ${at})`,
        activatedAt: sql`COALESCE(${users.activatedAt}, ${at})`,
        passkeyRequired: 0,
        // The stored locale of an unclaimed account is provisional (an invite source's language or the column default), so
        // claiming it with a language of the person's own replaces it; without one it stays as the fallback it was.
        ...(locale ? { locale } : {}),
        ...(password ? { passwordHash: password.hash } : {}),
        ...(profile
          ? {
              ...names,
              // Without a name of the claimant's own: an invite keeps the one its product gave, a sign-up gets the default.
              displayName:
                names.displayName ??
                sql`CASE WHEN ${users.inviteExpiresAt} IS NULL THEN ${profile.fallbackName.slice(0, 50) || 'User'} ELSE ${users.displayName} END`,
              avatarUrl: profile.avatarUrl ?? null,
              showAvatar: 1,
            }
          : {}),
        tokenVersion: sql`${users.tokenVersion} + 1`,
        updatedAt: at,
      })
      .where(eq(users.id, userId)),
    db
      .delete(userIdentities)
      .where(
        and(
          eq(userIdentities.userId, userId),
          keepSsoSubject === undefined
            ? undefined
            : sql`NOT (${userIdentities.provider} = 'sso' AND ${userIdentities.subject} = ${keepSsoSubject})`,
        ),
      ),
    db.delete(passkeys).where(eq(passkeys.userId, userId)),
    // An unspent confirmation link sets a password and a name: it must not be applied to the claimed account later.
    db
      .update(oneTimeTokens)
      .set({ consumedAt: at, payload: null })
      .where(and(eq(oneTimeTokens.userId, userId), eq(oneTimeTokens.purpose, 'verify_email'), isNull(oneTimeTokens.consumedAt))),
    db
      .update(authSessions)
      .set({ revokedAt: at })
      .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt))),
  ]);
}

/** Live, active accounts only: what other people may see of someone (getProfiles, resolveUsername). */
// `is_active = 1` as a literal: getProfiles binds up to IN_LIST_CHUNK ids and nothing else.
const visible = and(isNull(users.deletedAt), sql`${users.isActive} = 1`);

/** Public display rows of the given ids; deleted and locked accounts are absent. One query per IN_LIST_CHUNK ids. */
export function visibleProfileStatements(env: Env, ids: readonly string[]) {
  return chunk([...new Set(ids)]).map((part) =>
    createDb(env.UNIAUTH_DB)
      .select({
        id: users.id,
        display_name: users.displayName,
        username: users.username,
        avatar_url: users.avatarUrl,
        show_avatar: users.showAvatar,
      })
      .from(users)
      .where(and(inArray(users.id, part), visible)),
  );
}

/** One row when the account is live and active, none otherwise. */
export function visibleStatement(env: Env, id: string) {
  return createDb(env.UNIAUTH_DB)
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, id), visible));
}

/** The account a (normalized) username belongs to, if it is live and active. */
export async function visibleIdByUsername(env: Env, username: string): Promise<string | null> {
  const row = await createDb(env.UNIAUTH_DB)
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.username, username), visible))
    .then(firstRow);
  return row?.id ?? null;
}
