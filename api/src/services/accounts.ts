import { eq } from 'drizzle-orm';
import * as z from 'zod';
import { createDb, firstRow, platformSettings, users } from '../db';
import type { Env } from '../env';
import { hashPassword } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { nameColumns } from '../lib/names';
import { verifyTurnstile } from '../lib/turnstile';
import { normalizeEmail } from '../lib/validate';
import { pickMailLang, resolveMailLang, resolveUnclaimedMailLang } from '../mail/locales';
import type { MailLang, MailMessage } from '../mail/types';
import { audit } from './audit';
import { clearFailures, ipLimit, keyLimit, mailBreaker, mailCap, mailIpCap, mayNotifyExists, preChallengeLimit } from './limits';
import { passwordSchoolFor } from './sso';
import { consumeToken, issueToken, voidTokens } from './tokens';
import { claimUnverifiedAccount, createUser, findById, findLiveByEmail, invalidateAllSessions } from './users';

/** Password policy: length only (no composition rules), within what PBKDF2 and the DB comfortably take. */
export const passwordSchema = z.string().min(8).max(128);

const send = (env: Env, msg: MailMessage) => env.UNIAUTH_MAIL_QUEUE.send(msg);

export interface RegisterInput {
  email: string;
  password: string;
  /** Used only when neither part is given. */
  displayName: string;
  givenName?: string | undefined;
  familyName?: string | undefined;
  turnstileToken?: string | undefined;
  ip?: string | undefined;
  /** The language the person is registering in; it becomes a new account's stored locale and the mail's language. */
  locale?: string | undefined;
  /** Raw Accept-Language (HTTP routes): the last fallback. */
  acceptLanguage?: string | undefined;
}

/**
 * Self-service sign-up, open to every product's entry point (docs/00-concept.md §9). The answer never says whether the
 * address already had an account: a new address gets a confirmation link, an unconfirmed one gets the link again (its
 * password is not changed), and a confirmed one gets a "you already have an account" notice. All three cost the same.
 */
export async function register(env: Env, input: RegisterInput): Promise<void> {
  const email = normalizeEmail(input.email);
  await preChallengeLimit(env, input.ip);
  if (!(await verifyTurnstile(env, input.turnstileToken, input.ip))) throw new AppError('auth.errTurnstileFailed');
  const db = createDb(env.UNIAUTH_DB);
  const paused = await db
    .select({ value: platformSettings.value })
    .from(platformSettings)
    .where(eq(platformSettings.key, 'signup.paused'))
    .then(firstRow);
  if (paused?.value === '1') throw new AppError('common.errUnavailable');
  await ipLimit(env, input.ip);
  await mailIpCap(env, input.ip);
  await keyLimit(env, `register:${email}`);
  await mailCap(env, email);
  await mailBreaker(env);

  const hint = { locale: input.locale, acceptLanguage: input.acceptLanguage };
  const displayName = nameColumns(input).displayName ?? input.displayName;
  const passwordHash = await hashPassword(input.password); // always, so the three outcomes take the same time
  // Read after the limits and the hash, not with the setting above: the owner may confirm the address meanwhile, and a confirmed
  // account must never be mailed a sign-up link.
  const existing = await findLiveByEmail(env, email);

  // A confirmed account's stored locale is its owner's choice and wins over the requester's language. A new account stores
  // the language the request asked for, and an unclaimed one (a roster invite, an unconfirmed sign-up) has only a provisional
  // locale, so the language of the person registering now decides the mail and is stored when they claim the account.
  const lang: MailLang = existing?.email_verified_at
    ? resolveMailLang(hint, existing.locale)
    : resolveUnclaimedMailLang(hint, existing?.locale);
  if (existing?.email_verified_at) {
    // One notice per recipient per 24 hours: registering the same address again and again cannot fill its owner's mailbox.
    if (await mayNotifyExists(env, email)) await send(env, { type: 'account_exists', to: email, name: existing.display_name, lang });
    return;
  }
  let user = existing;
  let made = false;
  if (!user) {
    try {
      user = await createUser(env, {
        email,
        displayName,
        givenName: input.givenName ?? null,
        familyName: input.familyName ?? null,
        passwordHash,
        emailVerified: false,
        locale: lang,
      });
      made = true;
    } catch (e) {
      // Two submits at once: the other one created the row; carry on with it (the answer is the same either way).
      user = await findLiveByEmail(env, email);
      if (!user) throw e;
    }
  }
  // Only the name travels in the link. The password typed here does not: this request may come from a stranger who put in somebody
  // else's address, so whoever follows the link chooses the password there (verifyEmail).
  if (!made) await voidTokens(env, 'verify_email', user.id); // an account made a moment ago has no earlier link
  const { id, token } = await issueToken(env, 'verify_email', user.id, {
    displayName,
    ...(input.givenName ? { givenName: input.givenName } : {}),
    ...(input.familyName ? { familyName: input.familyName } : {}),
  });
  await send(env, {
    type: 'account_link',
    kind: 'verifyEmail',
    to: email,
    name: displayName,
    lang,
    path: `/account/verify-email?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`,
  });
  if (!existing)
    await audit(env, { actorId: user.id, actorKind: 'user', action: 'account.register', ...(input.ip ? { ip: input.ip } : {}) });
}

/** The mail caps of `register`, for the confirmation a school sign-in asks for: before the account is made, and before each resend. */
export async function confirmationLimits(env: Env, email: string, ip: string | undefined): Promise<void> {
  await keyLimit(env, `register:${email}`);
  await mailIpCap(env, ip);
  await mailCap(env, email);
  await mailBreaker(env);
}

/**
 * The confirmation link of an account a school sign-in made for an address outside the school's domains (services/sso.ts). The link
 * keeps that school identity when spent; every other proof of the mailbox removes it (claimUnverifiedAccount).
 */
export async function sendSchoolConfirmation(
  env: Env,
  user: { id: string; email: string; displayName: string },
  input: { payload: Record<string, string>; schoolName: string; lang: MailLang },
): Promise<void> {
  await voidTokens(env, 'verify_email', user.id);
  const { id, token } = await issueToken(env, 'verify_email', user.id, input.payload);
  await send(env, {
    type: 'account_link',
    kind: 'verifyEmail',
    to: user.email,
    name: user.displayName,
    lang: input.lang,
    schoolName: input.schoolName,
    path: `/account/verify-email?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`,
  });
}

/**
 * Spend a confirmation link. The password is the one typed on the page behind it, never the one typed at sign-up: opening a link proves
 * the mailbox, not that its owner is the person who registered it. Whatever that person had chosen is gone.
 */
export async function verifyEmail(
  env: Env,
  input: { id: string; token: string; password: string; locale?: string | undefined },
): Promise<void> {
  const spent = await consumeToken(env, 'verify_email', input.id, input.token);
  if (!spent) throw new AppError('auth.errTokenInvalid');
  const user = await findById(env, spent.userId);
  if (!user || user.deleted_at !== null) throw new AppError('auth.errTokenInvalid');
  const { displayName, givenName, familyName } = spent.payload;
  const hash = await hashPassword(input.password);
  if (user.email_verified_at === null) {
    // First confirmation: the person who holds the mailbox takes the account over cleanly (see claimUnverifiedAccount), in
    // the language they are claiming it in when the page named one.
    await claimUnverifiedAccount(
      env,
      user.id,
      { hash },
      input.locale ? pickMailLang(input.locale) : undefined,
      // Links mailed before the name travelled with them leave the profile as it is.
      displayName ? { displayName, fallbackName: displayName, givenName, familyName } : undefined,
      spent.payload.sso, // only the link a school sign-in mailed carries it
    );
  } else {
    // Confirmed some other way meanwhile: the same as a password reset.
    await createDb(env.UNIAUTH_DB).update(users).set({ passwordHash: hash, updatedAt: Date.now() }).where(eq(users.id, user.id));
    await invalidateAllSessions(env, user.id);
  }
  await clearFailures(env, user.email);
  await audit(env, { actorId: spent.userId, actorKind: 'user', action: 'account.email_verified' });
}

/**
 * Always completes silently, so the response cannot be used to find out which addresses have accounts. `schoolPassword`: the
 * address's school checks passwords (by the domain alone), so the page and the mail say where that one is changed.
 */
export async function requestPasswordReset(
  env: Env,
  input: {
    email: string;
    turnstileToken?: string | undefined;
    ip?: string | undefined;
    locale?: string | undefined;
    acceptLanguage?: string | undefined;
  },
): Promise<{ schoolPassword?: true }> {
  const email = normalizeEmail(input.email);
  await preChallengeLimit(env, input.ip);
  if (!(await verifyTurnstile(env, input.turnstileToken, input.ip))) throw new AppError('auth.errTurnstileFailed');
  await ipLimit(env, input.ip);
  await mailIpCap(env, input.ip);
  await keyLimit(env, `forgot:${email}`);
  await mailCap(env, email);
  await mailBreaker(env);

  const school = (await passwordSchoolFor(env, email)) ? ({ schoolPassword: true } as const) : {};
  const user = await findLiveByEmail(env, email);
  if (!user || user.is_active !== 1) return school;
  const { id, token } = await issueToken(env, 'reset_password', user.id);
  await send(env, {
    type: 'account_link',
    kind: 'passwordReset',
    to: email,
    name: user.display_name,
    // The recipient's stored preference wins over the requester's page language; an unclaimed account has none yet, so the
    // page language is the fallback that also gets stored when the reset link claims the account.
    lang: user.email_verified_at ? resolveMailLang(input, user.locale) : resolveUnclaimedMailLang(input, user.locale),
    path: `/account/reset-password?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`,
    ...school,
  });
  return school;
}

/**
 * Spend a reset link and set the new password. Following the link proves the mailbox, so the address becomes confirmed; every
 * UniAuth session ends and every product refuses its next refresh (token_version).
 */
export async function resetPassword(
  env: Env,
  input: { id: string; token: string; password: string; locale?: string | undefined },
): Promise<void> {
  const spent = await consumeToken(env, 'reset_password', input.id, input.token);
  if (!spent) throw new AppError('auth.errTokenInvalid');
  const user = await findById(env, spent.userId);
  if (!user || user.deleted_at !== null || user.is_active !== 1) throw new AppError('auth.errTokenInvalid');
  const hash = await hashPassword(input.password);
  if (user.email_verified_at === null) {
    await claimUnverifiedAccount(env, user.id, { hash }, input.locale ? pickMailLang(input.locale) : undefined);
  } else {
    await createDb(env.UNIAUTH_DB).update(users).set({ passwordHash: hash, updatedAt: Date.now() }).where(eq(users.id, user.id));
    await invalidateAllSessions(env, user.id);
  }
  await clearFailures(env, user.email); // they just proved the mailbox: a lockout from forgetting the old password ends here
  await audit(env, { actorId: user.id, actorKind: 'user', action: 'account.password_reset' });
}
