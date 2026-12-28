import { and, eq } from 'drizzle-orm';
import { createDb, firstRow, runBatch, type Statement, userIdentities, users } from '../db';
import type { Env } from '../env';
import { randomToken, sha256Hex, verifyPassword } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { APPLE, GOOGLE, flag, issuedTo, nonceBound, verifyIdToken } from '../lib/oidc';
import { nonceExemptOf } from '../lib/providers';
import { MINUTE, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import type { MailLang } from '../mail/types';
import { audit } from './audit';
import { readWithClient } from './clients';
import { assertNotLockedOut, clearFailures, ipLimit, keyLimit, recordFailure } from './limits';
import { completeSignIn } from './signin';
import { refuseStaffAutoLink } from './staff';
import { notifyIdentityLinked } from './notices';
import { claimUnverifiedAccount, createUser, findById, findLiveByEmail, refreshFromProvider, userColumns, type UserRow } from './users';

export type Provider = 'google' | 'apple';

export interface IdSignInInput {
  provider: Provider;
  credential: string;
  nonce?: string | undefined;
  /** Apple sends the name only to the app, only the first time. */
  name?: string | undefined;
  givenName?: string | undefined;
  familyName?: string | undefined;
  /** The audiences this caller's tokens may carry (per product for RPC, from the environment for the hosted page). */
  audiences: readonly string[];
  ip?: string | undefined;
  clientId?: string | undefined;
  /** Hosted page only: the product the sign-in leads to, for the audit row alone (`clientId` is the calling product, and is checked). */
  auditClientId?: string | undefined;
  locale?: MailLang;
  /** Hosted page only: where a passkey must follow (`needsSecondStep`), leave it to the page instead of refusing. */
  deferSecondFactor?: boolean | undefined;
  /** Hosted page: sign-in writes are collected here for the caller's batch (see `completeSignIn`). */
  pending?: Statement[] | undefined;
}

export interface Verified {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  /** Google's given_name/family_name claims; Apple ID tokens carry neither. */
  givenName: string | null;
  familyName: string | null;
  /** Google's profile picture; Apple has none. */
  picture: string | null;
  /** Google's hosted-domain claim (a Workspace account); null for a personal account. */
  hostedDomain: string | null;
}

const REBIND_TTL = 10 * MINUTE;
const rebindKey = async (token: string) => `rebind:${await sha256Hex(token)}`;
const mismatchCode = { google: 'auth.errGoogleAccountMismatch', apple: 'auth.errAppleAccountMismatch' } as const;

/** Verify a Google or Apple credential (signature, issuer, audience, expiry, nonce) and read the claims we use. */
export async function verifyCredential(
  provider: Provider,
  credential: string,
  nonce: string | undefined,
  audiences: readonly string[],
  /** Google client ids whose tokens may omit the nonce (`nonceExemptOf(env)`); a call that passes none requires the nonce. */
  nonceExempt: readonly string[] = [],
): Promise<Verified> {
  if (audiences.filter(Boolean).length === 0) throw new AppError('auth.errProviderNotConfigured');
  const cfg = provider === 'google' ? GOOGLE : APPLE;
  const claims = await verifyIdToken(credential, { certsUrl: cfg.certsUrl, issuers: cfg.issuers, audiences });
  const required = provider === 'apple' || !issuedTo(claims.aud, nonceExempt);
  if (!(await nonceBound(claims.nonce, nonce, required))) throw new AppError('auth.errIdTokenInvalid');
  const email = typeof claims.email === 'string' ? normalizeEmail(claims.email) : null;
  return {
    sub: claims.sub,
    email,
    emailVerified: email !== null && flag(claims.email_verified),
    name: typeof claims.name === 'string' ? claims.name : null,
    givenName: typeof claims.given_name === 'string' && claims.given_name.trim() ? claims.given_name.trim() : null,
    familyName: typeof claims.family_name === 'string' && claims.family_name.trim() ? claims.family_name.trim() : null,
    picture: typeof claims.picture === 'string' && claims.picture.startsWith('https://') ? claims.picture : null,
    hostedDomain: typeof claims.hd === 'string' && claims.hd ? claims.hd.toLowerCase() : null,
  };
}

/** The provider's profile of the person signing in. A signed claim wins over a name part the caller passed on (Apple's). */
function profileFrom(input: IdSignInInput, v: Verified) {
  return {
    displayName: input.name?.trim() || v.name?.trim() || null,
    fallbackName: v.email?.split('@')[0] || 'User',
    givenName: v.givenName ?? (input.givenName?.trim() || null),
    familyName: v.familyName ?? (input.familyName?.trim() || null),
    avatarUrl: v.picture,
  };
}

/** The account a provider's subject is linked to; for a product's call, read together with the product's own row (its guard). */
async function linkedUser(env: Env, provider: Provider, sub: string, clientId: string | undefined): Promise<UserRow | undefined> {
  const db = createDb(env.UNIAUTH_DB);
  const statement = db
    .select(userColumns)
    .from(userIdentities)
    .innerJoin(users, eq(users.id, userIdentities.userId))
    .where(and(eq(userIdentities.provider, provider), eq(userIdentities.subject, sub)));
  return clientId ? (await readWithClient(env, clientId, [statement])).rows[0][0] : (await statement)[0];
}

async function identityOwner(env: Env, provider: Provider, sub: string): Promise<string | null> {
  const row = await createDb(env.UNIAUTH_DB)
    .select({ user_id: userIdentities.userId })
    .from(userIdentities)
    .where(and(eq(userIdentities.provider, provider), eq(userIdentities.subject, sub)))
    .then(firstRow);
  return row?.user_id ?? null;
}

async function linkIdentity(env: Env, userId: string, provider: Provider, v: Verified): Promise<void> {
  await createDb(env.UNIAUTH_DB)
    .insert(userIdentities)
    .values({
      provider,
      subject: v.sub,
      userId,
      email: v.email,
      emailVerified: v.emailVerified ? 1 : 0,
      createdAt: now(),
      lastUsedAt: now(),
    });
}

/** The subject of the user's identity at `provider`, if any (one per provider: ux_identity_user_provider). */
async function subjectOf(env: Env, userId: string, provider: Provider): Promise<{ subject: string } | null> {
  return (
    (await createDb(env.UNIAUTH_DB)
      .select({ subject: userIdentities.subject })
      .from(userIdentities)
      .where(and(eq(userIdentities.userId, userId), eq(userIdentities.provider, provider)))
      .then(firstRow)) ?? null
  );
}

export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return at < 1 ? '***' : `${email[0]}***${email.slice(at)}`;
}

async function methodsOf(env: Env, user: UserRow): Promise<string[]> {
  const results = await createDb(env.UNIAUTH_DB)
    .select({ provider: userIdentities.provider })
    .from(userIdentities)
    .where(eq(userIdentities.userId, user.id));
  return [...(user.password_hash ? ['password'] : []), ...results.map((r) => r.provider)];
}

/**
 * Sign in with a Google or Apple credential (docs/02-rpc-api.md §3.1; rules from UniCou SDD §22.15):
 *  1. a linked account signs in;
 *  2. otherwise the provider must vouch for the e-mail, and an account with that e-mail gets the identity linked,
 *     unless it already has a different identity of the same provider (409 + rebind token: an e-mail alone never moves a binding);
 *  3. otherwise a new account is created.
 * Linking to an account whose own e-mail was never confirmed first removes its password and ends its sessions: whoever
 * pre-registered that address does not keep access once the real owner shows up.
 */
export async function idTokenSignIn(env: Env, input: IdSignInInput): Promise<{ user: UserRow; created: boolean }> {
  await ipLimit(env, input.ip);
  const v = await verifyCredential(input.provider, input.credential, input.nonce, input.audiences, nonceExemptOf(env));
  const profile = profileFrom(input, v);

  const owner = await linkedUser(env, input.provider, v.sub, input.clientId);
  if (owner) {
    if (owner.deleted_at !== null) throw new AppError('auth.errIdTokenInvalid');
    // A binding on an account whose address was never confirmed was planted by whoever registered it; it opens nothing.
    if (owner.email_verified_at === null) throw new AppError('auth.errEmailUnverified');
    const refreshed = await refreshFromProvider(env, owner, profile);
    await completeSignIn(env, refreshed, input.provider, {
      ip: input.ip,
      clientId: input.clientId ?? input.auditClientId,
      deferSecondFactor: input.deferSecondFactor,
      pending: input.pending,
      also: [
        createDb(env.UNIAUTH_DB)
          .update(userIdentities)
          .set({ lastUsedAt: now() })
          .where(and(eq(userIdentities.provider, input.provider), eq(userIdentities.subject, v.sub))),
      ],
    });
    return { user: refreshed, created: false };
  }

  if (!v.email || !v.emailVerified) throw new AppError('auth.errEmailUnverified');
  const existing = await findLiveByEmail(env, v.email);

  if (existing) {
    // An account whose address was never confirmed has no binding worth protecting: its identities are the pre-registrant's.
    const same = existing.email_verified_at === null ? null : await subjectOf(env, existing.id, input.provider);
    if (same) {
      const rebindToken = randomToken();
      await env.UNIAUTH_KV.put(
        await rebindKey(rebindToken),
        JSON.stringify({ userId: existing.id, provider: input.provider, sub: v.sub, email: v.email }),
        {
          expirationTtl: REBIND_TTL / 1000,
        },
      );
      throw new AppError(mismatchCode[input.provider], undefined, {
        rebindToken,
        email: maskEmail(existing.email),
        methods: await methodsOf(env, existing),
      });
    }
    // An e-mail match alone never opens an account that asks for a passkey: the second factor comes first (the person signs in with
    // it, then links the provider from the account page). Nothing is linked here.
    if (existing.passkey_required === 1) throw new AppError('auth.errSecondFactorRequired');
    await refuseStaffAutoLink(env, existing.id);
    if (existing.email_verified_at === null) await claimUnverifiedAccount(env, existing.id, { hash: null }, input.locale, profile);
    await linkIdentity(env, existing.id, input.provider, v);
    const user = await refreshFromProvider(env, (await findById(env, existing.id)) as UserRow, profile);
    await audit(env, { actorId: user.id, actorKind: 'user', action: 'identity.link', detail: { provider: input.provider } });
    await notifyIdentityLinked(
      env,
      user,
      input.provider === 'google' ? 'Google' : 'Apple',
      input.locale ? { locale: input.locale } : undefined,
    );
    await completeSignIn(env, user, input.provider, {
      ip: input.ip,
      clientId: input.clientId ?? input.auditClientId,
      deferSecondFactor: input.deferSecondFactor,
      pending: input.pending,
    });
    return { user, created: false };
  }

  const user = await createUser(env, {
    email: v.email,
    displayName: profile.displayName ?? profile.fallbackName,
    givenName: profile.givenName,
    familyName: profile.familyName,
    emailVerified: true,
    locale: input.locale ?? 'zh-TW',
    avatarUrl: profile.avatarUrl,
  });
  await linkIdentity(env, user.id, input.provider, v);
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'account.register', detail: { provider: input.provider } });
  await completeSignIn(env, user, input.provider, {
    ip: input.ip,
    clientId: input.clientId ?? input.auditClientId,
    deferSecondFactor: input.deferSecondFactor,
    pending: input.pending,
  });
  return { user, created: true };
}

export type RebindProof = { type: 'password'; password: string } | { type: Provider; credential: string; nonce?: string | undefined };

/**
 * Move a provider binding to a new provider account after the 409 above. The caller proves ownership of the account with
 * one of its *existing* sign-in methods (its password, or the provider account currently bound): the e-mail alone is not enough.
 */
export async function rebind(
  env: Env,
  input: {
    rebindToken: string;
    proof: RebindProof;
    audiences: Record<Provider, readonly string[]>;
    ip?: string | undefined;
    clientId?: string | undefined;
    deferSecondFactor?: boolean | undefined;
    pending?: Statement[] | undefined;
  },
): Promise<UserRow> {
  await ipLimit(env, input.ip);
  const key = await rebindKey(input.rebindToken);
  const raw = await env.UNIAUTH_KV.get(key);
  if (!raw) throw new AppError('auth.errRebindTokenInvalid');
  const grant = JSON.parse(raw) as { userId: string; provider: Provider; sub: string };
  await keyLimit(env, `rebind:${grant.userId}`);

  const user = await findById(env, grant.userId);
  const current = await subjectOf(env, grant.userId, grant.provider);
  // The account changed since the token was made (binding moved or removed): start over.
  if (!user || user.deleted_at !== null || !current || current.subject === grant.sub) throw new AppError('auth.errRebindTokenInvalid');

  const proof = input.proof;
  let proven: boolean;
  if (proof.type === 'password') {
    // Same failure counter as sign-in: this is a password check too, and rebind tokens are cheap to get.
    const failures = await assertNotLockedOut(env, user.email);
    proven = user.password_hash !== null && (await verifyPassword(proof.password, user.password_hash));
    if (proven) {
      if (failures > 0) await clearFailures(env, user.email);
    } else await recordFailure(env, user.email);
  } else {
    const v = await verifyCredential(proof.type, proof.credential, proof.nonce, input.audiences[proof.type], nonceExemptOf(env));
    proven = (await identityOwner(env, proof.type, v.sub)) === user.id && !(proof.type === grant.provider && v.sub === grant.sub);
  }
  if (!proven) throw new AppError('auth.errInvalidCredentials');
  // Before anything moves: with two-step verification on, or on a staff account, a password alone does not hand the binding over (the new
  // Google / Apple account would then sign in without the passkey).
  if (proof.type === 'password') {
    if (user.passkey_required === 1) throw new AppError('auth.errSecondFactorRequired');
    await refuseStaffAutoLink(env, user.id);
  }

  if ((await identityOwner(env, grant.provider, grant.sub)) !== null) throw new AppError('auth.errIdentityTaken');
  const db = createDb(env.UNIAUTH_DB);
  await runBatch(db, [
    db.delete(userIdentities).where(and(eq(userIdentities.userId, user.id), eq(userIdentities.provider, grant.provider))),
    db.insert(userIdentities).values({
      provider: grant.provider,
      subject: grant.sub,
      userId: user.id,
      email: (JSON.parse(raw) as { email: string }).email,
      emailVerified: 1,
      createdAt: now(),
      lastUsedAt: now(),
    }),
  ]);
  await env.UNIAUTH_KV.delete(key);
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'identity.rebind', detail: { provider: grant.provider } });
  await completeSignIn(env, user, proof.type === 'password' ? 'pwd' : grant.provider, {
    ip: input.ip,
    clientId: input.clientId,
    deferSecondFactor: input.deferSecondFactor,
    pending: input.pending,
  });
  return user;
}
