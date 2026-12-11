import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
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
  locale: MailLang;
  is_active: number;
  passkey_required: number;
  token_version: number;
  updated_at: number;
  deleted_at: number | null;
}

const COLUMNS =
  'id, email, email_verified_at, password_hash, username, display_name, given_name, family_name, avatar_url, locale, is_active, passkey_required, token_version, updated_at, deleted_at';

export function toAuthUser(u: UserRow): AuthUser {
  return {
    id: u.id,
    email: u.email,
    emailVerified: u.email_verified_at !== null,
    username: u.username,
    displayName: u.display_name,
    givenName: u.given_name,
    familyName: u.family_name,
    avatarUrl: u.avatar_url,
    locale: u.locale,
    tokenVersion: u.token_version,
    profileVersion: u.updated_at,
    hasPassword: u.password_hash !== null,
    passkeyRequired: u.passkey_required === 1,
  };
}

/** Live accounts only: a deleted row keeps its id for the products' foreign keys but is never "found" by e-mail. */
export async function findLiveByEmail(env: Env, email: string): Promise<UserRow | null> {
  return env.UNIAUTH_DB.prepare(`SELECT ${COLUMNS} FROM users WHERE email = ? AND deleted_at IS NULL`).bind(email).first<UserRow>();
}

export function findByIdStatement(env: Env, id: string): D1PreparedStatement {
  return env.UNIAUTH_DB.prepare(`SELECT ${COLUMNS} FROM users WHERE id = ?`).bind(id);
}

export async function findById(env: Env, id: string): Promise<UserRow | null> {
  return findByIdStatement(env, id).first<UserRow>();
}

export async function requireLiveUser(env: Env, id: string): Promise<UserRow> {
  const user = await findById(env, id);
  if (!user || user.deleted_at !== null) throw new AppError('auth.errSessionExpired');
  if (user.is_active !== 1) throw new AppError('auth.errAccountDisabled');
  return user;
}

/** The upsert behind `touchProduct`, for a `db.batch`; its row is `{ first_seen_at }`, and "new to the product" means it equals `at`. */
export function touchProductStatement(env: Env, userId: string, clientId: string, at: number): D1PreparedStatement {
  return env.UNIAUTH_DB.prepare(
    'INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, client_id) DO UPDATE SET last_seen_at = excluded.last_seen_at RETURNING first_seen_at',
  ).bind(userId, clientId, at, at);
}

export async function touchProduct(env: Env, userId: string, clientId: string, at: number): Promise<boolean> {
  const inserted = await touchProductStatement(env, userId, clientId, at).first<{ first_seen_at: number }>();
  return inserted?.first_seen_at === at;
}

export async function createUser(
  env: Env,
  u: {
    email: string;
    displayName: string;
    passwordHash?: string | null;
    emailVerified: boolean;
    locale: MailLang;
    avatarUrl?: string | null;
  },
): Promise<UserRow> {
  const id = uuidv7();
  const at = Date.now();
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO users (id, email, email_verified_at, password_hash, display_name, avatar_url, locale, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      id,
      u.email,
      u.emailVerified ? at : null,
      u.passwordHash ?? null,
      u.displayName.slice(0, 50) || 'User',
      u.avatarUrl ?? null,
      u.locale,
      at,
      at,
    )
    .run();
  return (await findById(env, id)) as UserRow;
}

/** Sign every browser out of UniAuth and make every product refuse its next refresh: password change, takeover protection. */
export async function invalidateAllSessions(env: Env, userId: string): Promise<void> {
  const at = Date.now();
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare('UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(at, userId),
    env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(at, userId),
  ]);
}
