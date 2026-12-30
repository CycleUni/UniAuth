/** Pre-created accounts for a product's roster (UniCou §6.7): no password, unverified, claimed by whoever proves the mailbox. */
import { and, eq, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import {
  accountSanctions,
  auditEvents,
  authSessions,
  createDb,
  writtenRows,
  firstRow,
  mailSent,
  mergeRequests,
  oneTimeTokens,
  outer,
  passkeys,
  rawStatement,
  runBatch,
  schoolVerifications,
  staffInvites,
  staffRoles,
  studentIdRequests,
  userConsents,
  userIdentities,
  userProducts,
  users,
  userSchools,
} from '../db';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { DAY, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { pickMailLang } from '../mail/locales';
import type { InviteResult } from '../rpc/types';
import { findLiveByEmail, touchProductStatement } from './users';

/**
 * A pending invite's locale is provisional, never the recipient's choice: the product passes the language it knows from the
 * invite source (the course's or the inviter's language) when it has one, and the column default stands in when it does not.
 * `users.locale` stays NOT NULL with its default, so existing rows need no migration; the pending state itself (never
 * activated, never confirmed, no password) is the "not set yet" marker, mail to an unclaimed account lets the claiming
 * person's language win, and claiming the account stores that language (see claimUnverifiedAccount).
 */

export const INVITE_TTL = 14 * DAY;
/** The furthest a product can push an invite out (UniCou keeps invitations for a term). */
export const INVITE_MAX = 180 * DAY;

/** A pending account: made by an invite, never claimed (no sign-in, no confirmed address, no password). */
const PENDING = and(isNull(users.activatedAt), isNull(users.emailVerifiedAt), isNull(users.passwordHash)) as SQL;
/** The same for the subselect's `u` in `createInvites`. */
const PENDING_U = sql`u.activated_at IS NULL AND u.email_verified_at IS NULL AND u.password_hash IS NULL`;

/** `ids` as one bound JSON array (a roster can be long; one parameter keeps the statement small). */
const inJson = (column: SQL | AnyColumn, ids: string) => sql`${column} IN (SELECT jsonb_array_elements_text(${ids}::jsonb))`;

/** An invite is never shortened: the later of the stored date and `target`. */
const extended = (target: number) => sql`GREATEST(COALESCE(${users.inviteExpiresAt}, 0), ${target})`;

/** The date a product asked for, capped at INVITE_MAX from now; 14 days when it asked for none. */
const inviteTarget = (at: number, expiresAt: number | undefined) => Math.min(expiresAt ?? at + INVITE_TTL, at + INVITE_MAX);

interface InvitedPerson {
  email: string;
  displayName?: string | undefined;
}
interface InviteTerms {
  expiresAt?: number | undefined;
  /** The invite source's language (course or inviter), when the product knows it; provisional until the account is claimed. */
  locale?: string | undefined;
  clientId: string;
}

const invitedName = (email: string, displayName: string | undefined) => (displayName?.trim() || email.split('@')[0] || 'User').slice(0, 50);

/** What a repeated invite changes on an account that is still pending: the date, and the newer source language. */
const renewal = (target: number, at: number, locale: string | undefined) => ({
  inviteExpiresAt: extended(target),
  updatedAt: at,
  ...(locale ? { locale: pickMailLang(locale) } : {}),
});

export async function createInvite(env: Env, input: InvitedPerson & InviteTerms): Promise<InviteResult> {
  const email = normalizeEmail(input.email);
  const at = now();
  if (input.expiresAt !== undefined && input.expiresAt <= at) throw new AppError('common.errValidation', { expiresAt: 'past' });
  const target = inviteTarget(at, input.expiresAt);
  const db = createDb(env.UNIAUTH_DB);
  // The product's mark goes in the same statement as the account's write (`users.id` is checked when the statement ends).
  const touched = (userId: string) => db.$with('touched').as(touchProductStatement(env, userId, input.clientId, at));
  const existing = await findLiveByEmail(env, email);
  if (existing) {
    // A pending invite is extended, never shortened; a real account is left alone (the product just learns it exists).
    // A real (non-pending) account matches nothing.
    const row = await db
      .with(touched(existing.id))
      .update(users)
      .set(renewal(target, at, input.locale))
      .where(and(eq(users.id, existing.id), PENDING))
      .returning({ invite_expires_at: users.inviteExpiresAt })
      .then(firstRow);
    return { userId: existing.id, created: false, activated: row === undefined, expiresAt: row?.invite_expires_at ?? null };
  }
  const id = uuidv7();
  await db
    .with(touched(id))
    .insert(users)
    .values({
      id,
      email,
      displayName: invitedName(email, input.displayName),
      // The invite source's language when known; otherwise the column default as a placeholder until the account is claimed.
      ...(input.locale ? { locale: pickMailLang(input.locale) } : {}),
      inviteExpiresAt: target,
      createdAt: at,
      updatedAt: at,
    });
  return { userId: id, created: true, activated: false, expiresAt: target };
}

/**
 * `createInvite` for a whole roster, in one transaction: one answer per entry, in the order given, an address named twice getting the
 * same one (the first name counts). Rows are written and locked in one order (address, then id), so two teachers importing the
 * same class at once wait for each other instead of deadlocking. Real accounts are not locked: a sign-in holds its `user_products` row
 * and then wants the account, the other way round.
 */
export async function createInvites(env: Env, input: InviteTerms & { invites: InvitedPerson[] }): Promise<InviteResult[]> {
  const at = now();
  if (input.expiresAt !== undefined && input.expiresAt <= at) throw new AppError('common.errValidation', { expiresAt: 'past' });
  const target = inviteTarget(at, input.expiresAt);
  const people = new Map<string, { id: string; email: string; name: string }>();
  for (const p of input.invites) {
    const email = normalizeEmail(p.email);
    if (!people.has(email)) people.set(email, { id: uuidv7(), email, name: invitedName(email, p.displayName) });
  }
  if (people.size === 0) return [];
  const fresh = JSON.stringify([...people.values()]);
  const emails = JSON.stringify([...people.keys()]);
  const freshIds = JSON.stringify([...people.values()].map((p) => p.id));
  const locale = input.locale ? pickMailLang(input.locale) : undefined;
  const db = createDb(env.UNIAUTH_DB);
  const [, renewed, live] = await runBatch(db, [
    // An address with a live account (also one another request is creating right now: this waits for it) is left to the next statement.
    rawStatement(
      db,
      sql`INSERT INTO users (id, email, display_name, invite_expires_at, created_at, updated_at${locale ? sql`, locale` : sql``})
          SELECT r.id, r.email, r.name, ${target}::bigint, ${at}::bigint, ${at}::bigint${locale ? sql`, ${locale}::text` : sql``}
          FROM jsonb_to_recordset(${fresh}::jsonb) AS r(id text, email text, name text)
          ORDER BY r.email ON CONFLICT (email) WHERE deleted_at IS NULL DO NOTHING`,
    ),
    db
      .update(users)
      .set(renewal(target, at, input.locale))
      .where(
        and(
          sql`${users.id} IN (SELECT u.id FROM users u WHERE ${inJson(sql`u.email`, emails)} AND u.deleted_at IS NULL
              AND NOT ${inJson(sql`u.id`, freshIds)} AND ${PENDING_U} ORDER BY u.id FOR NO KEY UPDATE)`,
          PENDING,
        ),
      )
      .returning({ id: users.id, invite_expires_at: users.inviteExpiresAt }),
    rawStatement(
      db,
      sql`WITH live AS (SELECT id, email FROM users WHERE ${inJson(sql`email`, emails)} AND deleted_at IS NULL),
            touched AS (INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at)
              SELECT id, ${input.clientId}::text, ${at}::bigint, ${at}::bigint FROM live ORDER BY id
              ON CONFLICT (user_id, client_id) DO UPDATE SET last_seen_at = excluded.last_seen_at)
          SELECT id, email FROM live`,
    ),
  ]);
  const dates = new Map(renewed.map((r) => [r.id, r.invite_expires_at]));
  const answers = new Map<string, InviteResult>();
  for (const { id, email } of live as { id: string; email: string }[]) {
    const created = people.get(email)?.id === id;
    // Not made here and not renewed: a real account, left alone.
    answers.set(email, {
      userId: id,
      created,
      activated: !created && !dates.has(id),
      expiresAt: created ? target : (dates.get(id) ?? null),
    });
  }
  const out: InviteResult[] = [];
  for (const p of input.invites) {
    const email = normalizeEmail(p.email);
    let answer = answers.get(email);
    if (!answer) {
      // Its account was deleted between the statements above.
      answer = await createInvite(env, { ...p, expiresAt: input.expiresAt, locale: input.locale, clientId: input.clientId });
      answers.set(email, answer);
    }
    out.push(answer);
  }
  return out;
}

/**
 * Extend this product's pending invites to [expiresAt] (capped, never shortened) and list which of the ids have been
 * claimed meanwhile. Ids of other products, deleted accounts or unknown ids are in neither list. A date that is not in
 * the future extends nothing: the product's cleanup asks that way to learn who has activated before it deletes.
 */
export async function extendInvites(
  env: Env,
  clientId: string,
  input: { userIds: string[]; expiresAt: number },
): Promise<{ invites: { userId: string; expiresAt: number }[]; activated: string[] }> {
  const at = now();
  const ids = JSON.stringify(input.userIds);
  const db = createDb(env.UNIAUTH_DB);
  const p = userProducts;
  if (input.expiresAt > at) {
    await db
      .update(users)
      .set({ inviteExpiresAt: extended(inviteTarget(at, input.expiresAt)), updatedAt: at })
      .where(
        and(
          inJson(users.id, ids),
          isNull(users.deletedAt),
          PENDING,
          sql`EXISTS (SELECT 1 FROM ${p} WHERE ${p.userId} = ${outer(users.id)} AND ${p.clientId} = ${clientId})`,
        ),
      );
  }
  const results = await db
    .select({ id: users.id, invite_expires_at: users.inviteExpiresAt, pending: sql<number>`((${PENDING}))::int` })
    .from(users)
    .innerJoin(p, and(eq(p.userId, users.id), eq(p.clientId, clientId)))
    .where(and(inJson(users.id, ids), isNull(users.deletedAt)));
  const byId = new Map(results.map((r) => [r.id, r]));
  const invites: { userId: string; expiresAt: number }[] = [];
  const activated: string[] = [];
  for (const id of new Set(input.userIds)) {
    const r = byId.get(id);
    if (r === undefined) continue;
    if (r.pending !== 1) activated.push(id);
    else if (r.invite_expires_at !== null) invites.push({ userId: id, expiresAt: r.invite_expires_at });
  }
  return { invites, activated };
}

/** Audit rows are kept this long (the privacy text says so); mail ids only need to cover the queue's retries. */
export const AUDIT_RETENTION = 365 * DAY;
/** Failed sign-ins are the noisiest rows and only matter while an attack or a complaint is fresh: they go after 30 days, well inside the stated 365. */
export const LOGIN_FAILED_RETENTION = 30 * DAY;
/** School invitations are kept this long after they expired or were accepted. */
export const STAFF_INVITE_RETENTION = 30 * DAY;

/**
 * Housekeeping (daily cron), all set-based:
 * - unclaimed invites past their date, and self-registrations never confirmed (no sign-in, no product, no provider, 14 days; a school sign-in that was
 *   never confirmed is no provider);
 * - spent or expired tokens and sessions;
 * - audit rows past their retention, old mail ids, finished merge requests, old school invitations.
 */
export async function cleanup(env: Env): Promise<{ invites: number }> {
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const u = users;
  const stale = and(
    isNull(u.deletedAt),
    or(
      and(isNull(u.activatedAt), isNotNull(u.inviteExpiresAt), lt(u.inviteExpiresAt, at)),
      and(
        isNull(u.activatedAt),
        isNull(u.inviteExpiresAt),
        isNull(u.emailVerifiedAt),
        isNull(u.lastLoginAt),
        lt(u.createdAt, at - INVITE_TTL),
        // A school sign-in that made an account nobody confirmed (services/sso.ts) does not keep it.
        notInArray(
          u.id,
          db
            .select({ id: userIdentities.userId })
            .from(userIdentities)
            .where(sql`NOT (${userIdentities.provider} = 'sso' AND ${userIdentities.emailVerified} = 0)`),
        ),
        notInArray(u.id, db.select({ id: passkeys.userId }).from(passkeys)),
      ),
    ),
  );
  const ids = db.select({ id: u.id }).from(u).where(stale);
  const results = await runBatch(db, [
    db.delete(staffRoles).where(inArray(staffRoles.userId, ids)),
    db.delete(userSchools).where(inArray(userSchools.userId, ids)),
    db.delete(schoolVerifications).where(inArray(schoolVerifications.userId, ids)),
    db.delete(studentIdRequests).where(inArray(studentIdRequests.userId, ids)),
    db.delete(userProducts).where(inArray(userProducts.userId, ids)),
    db.delete(oneTimeTokens).where(inArray(oneTimeTokens.userId, ids)),
    db.delete(authSessions).where(inArray(authSessions.userId, ids)),
    db.delete(userConsents).where(inArray(userConsents.userId, ids)),
    // account_sanctions.user_id REFERENCES users (migration 0012): a staff-imposed lock on a never-used account must not block the delete.
    db.delete(accountSanctions).where(inArray(accountSanctions.userId, ids)),
    db.delete(mergeRequests).where(or(inArray(mergeRequests.fromUserId, ids), inArray(mergeRequests.toUserId, ids))),
    db.delete(userIdentities).where(inArray(userIdentities.userId, ids)),
    db.delete(users).where(stale),
    db.delete(oneTimeTokens).where(lt(oneTimeTokens.expiresAt, at - DAY)),
    db.delete(authSessions).where(lt(authSessions.expiresAt, at - DAY)),
    db.delete(auditEvents).where(lt(auditEvents.at, at - AUDIT_RETENTION)),
    db.delete(mailSent).where(lt(mailSent.sentAt, at - 7 * DAY)),
    db.delete(mergeRequests).where(and(ne(mergeRequests.status, 'pending'), lt(mergeRequests.updatedAt, at - 30 * DAY))),
    // The action as a literal, not a parameter: Postgres uses the partial index `ix_audit_login_failed` only when it can see it.
    db.delete(auditEvents).where(and(sql`${auditEvents.action} = 'auth.login_failed'`, lt(auditEvents.at, at - LOGIN_FAILED_RETENTION))),
    db
      .delete(staffInvites)
      .where(
        or(
          and(isNull(staffInvites.acceptedAt), lt(staffInvites.expiresAt, at - STAFF_INVITE_RETENTION)),
          lt(staffInvites.acceptedAt, at - STAFF_INVITE_RETENTION),
        ),
      ),
  ]);
  return { invites: writtenRows(results[11]) };
}
