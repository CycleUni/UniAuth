/**
 * Platform-level sanctions (docs/08-account-boundary.md §C, decisions C0–C5; migration 0012).
 * `users.is_active` stays the materialised "no sanction in force" flag that every existing check reads; this module keeps it true:
 * 0 while any sanction is in force, 1 again only when none is left (and the account is not deleted).
 *
 * Expiry (suspension) never sends an event: the snapshot carries `restriction.expiresAt` and products lift by their own clock.
 * UniAuth settles it lazily (when a person tries to sign in) and by cron (`settleExpired`), which only marks rows and flips the flag.
 */
import { and, count, desc, eq, exists, gt, isNotNull, isNull, lte, ne, notExists, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import * as z from 'zod';
import { accountSanctions, auditEvents, authSessions, createDb, firstRow, runBatch, users, writtenRows } from '../db';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { DAY, now } from '../lib/time';
import type { Restriction } from '../rpc/types';
import { auditStatement } from './audit';
import { eventIntent, publishEvent } from './events';
import { restrictionOf } from './standing';
import { findById } from './users';

export const REASON_CODES = ['security', 'fraud', 'harassment', 'spam', 'illegal', 'tos', 'other'] as const;
export const KINDS = ['security_lock', 'ban', 'suspension'] as const;
export type SanctionKind = Restriction['kind'];

/** Ended sanctions (with their internal notes) are kept this long for appeals and repeat offences (docs/08 C5). */
export const SANCTION_RETENTION = 2 * 365 * DAY;
/**
 * Once the account is deleted, a sanction row is kept this long after the LATER of the deletion and the end of the sanction
 * (docs/08 C5, docs/13; decided by Claude on 2026-12-12, the user may override). Sanctions of accounts that still exist keep SANCTION_RETENTION.
 */
export const DELETED_ACCOUNT_SANCTION_RETENTION = 365 * DAY;
/** A permanent ban (no end date) is reviewed by staff at least this often; the review is recorded in `reviewed_at` (0016, docs/08 C5). */
export const BAN_REVIEW_INTERVAL = 2 * 365 * DAY;
/** A suspension is never longer than this: a longer one is a ban. */
export const MAX_SUSPENSION = 5 * 365 * DAY;

export const sanctionInput = z
  .object({
    kind: z.enum(KINDS),
    reasonCode: z.enum(REASON_CODES),
    /** Shown to the person. Say it TO them. Required for ban and suspension; never for a security lock. */
    publicNote: z.string().trim().min(1).max(300).optional(),
    /** Staff only; never leaves UniAuth through RPC, events or the audit trail. */
    internalNote: z.string().trim().min(1).max(1000).optional(),
    appealUrl: z
      .url({ protocol: /^https$/ })
      .max(500)
      .optional(),
    /** Epoch ms. Required for a suspension, forbidden for anything else. */
    expiresAt: z.number().int().optional(),
  })
  .superRefine((v, ctx) => {
    const bad = (path: string, message: string) => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (v.kind === 'security_lock') {
      if (v.reasonCode !== 'security') bad('reasonCode', 'security_lock_uses_security');
      if (v.publicNote !== undefined) bad('publicNote', 'not_shown_for_security_lock');
      if (v.expiresAt !== undefined) bad('expiresAt', 'not_allowed');
    } else {
      if (v.reasonCode === 'security') bad('reasonCode', 'reserved_for_security_lock');
      if (v.publicNote === undefined) bad('publicNote', 'required');
      if (v.kind === 'ban' && v.expiresAt !== undefined) bad('expiresAt', 'not_allowed');
      if (v.kind === 'suspension' && v.expiresAt === undefined) bad('expiresAt', 'required');
    }
  });
export type SanctionInput = z.infer<typeof sanctionInput>;

/** What the sign-in refusal and the products show: never the internal note. */
export const restrictionExtra = (r: Restriction) => ({
  kind: r.kind,
  reasonCode: r.reasonCode,
  publicNote: r.publicNote,
  expiresAt: r.expiresAt,
  appealUrl: r.appealUrl,
});

interface ActiveRow {
  kind: SanctionKind;
  reason_code: string;
  public_note: string | null;
  appeal_url: string | null;
  starts_at: number;
  expires_at: number | null;
}
const S = accountSanctions;
/** In force at `at`: not lifted, started, not yet ended. */
const inForce = (at: number): SQL => and(isNull(S.liftedAt), lte(S.startsAt, at), or(isNull(S.expiresAt), gt(S.expiresAt, at))) as SQL;
const one = { x: sql`1` };

/**
 * Called where a sign-in meets `is_active = 0`. Throws what the person may be told: `auth.errAccountRestricted` with the public
 * reason when a sanction is in force, plain `auth.errAccountDisabled` otherwise (an old-style lock, a deleted or merged account).
 * When the only sanctions left are ones that have ended and nothing settled them yet, it settles them and returns (the account is
 * fine): `user.is_active` is updated so the caller carries on.
 */
export async function refuseIfRestricted(env: Env, user: { id: string; is_active: number }): Promise<void> {
  if (user.is_active === 1) return;
  const at = now();
  const results: ActiveRow[] = await createDb(env.UNIAUTH_DB)
    .select({
      kind: S.kind,
      reason_code: S.reasonCode,
      public_note: S.publicNote,
      appeal_url: S.appealUrl,
      starts_at: S.startsAt,
      expires_at: S.expiresAt,
    })
    .from(S)
    .where(and(eq(S.userId, user.id), inForce(at)));
  const restriction = restrictionOf(results);
  if (restriction) throw new AppError('auth.errAccountRestricted', undefined, restrictionExtra(restriction));
  if (await settleUser(env, user.id, at)) {
    user.is_active = 1;
    return;
  }
  throw new AppError('auth.errAccountDisabled');
}

/**
 * Mark a person's ended suspensions as lifted (by time) and switch the account on when nothing is left. One batch; the audit row is
 * written only when something ended. No event (docs/11 S5). Returns whether the account was switched back on.
 */
export async function settleUser(env: Env, userId: string, at: number = now()): Promise<boolean> {
  const db = createDb(env.UNIAUTH_DB);
  const ended = and(eq(S.userId, userId), isNull(S.liftedAt), isNotNull(S.expiresAt), lte(S.expiresAt, at));
  const a = auditEvents;
  const results = await runBatch(db, [
    // The audit row first: it looks at the rows the next statement marks. INSERT … SELECT (every audit_events column, schema order).
    db.insert(a).select(
      sql`SELECT ${uuidv7(at)}, ${at}, NULL, 'system', NULL, 'admin.sanction_expired', ${userId}, NULL, '{"kind":"suspension"}', NULL
          WHERE ${exists(db.select(one).from(S).where(ended))}`,
    ),
    db
      .update(accountSanctions)
      .set({ liftedAt: sql`${S.expiresAt}`, liftReason: 'expired' })
      .where(ended),
    db
      .update(users)
      .set({ isActive: 1, lockReason: null, updatedAt: at })
      .where(
        and(
          eq(users.id, userId),
          eq(users.isActive, 0),
          isNull(users.deletedAt),
          notExists(
            db
              .select(one)
              .from(S)
              .where(and(eq(S.userId, userId), isNull(S.liftedAt))),
          ),
          exists(
            db
              .select(one)
              .from(S)
              .where(and(eq(S.userId, userId), eq(S.liftReason, 'expired'))),
          ),
        ),
      ),
  ]);
  return writtenRows(results[2]) > 0;
}

/** Cron (daily): settle everyone whose suspension has ended, 100 people per round, at most SETTLE_ROUNDS rounds. Returns how many people. */
export async function settleExpired(env: Env, at: number = now()): Promise<number> {
  let settled = 0;
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const results = await createDb(env.UNIAUTH_DB)
      .selectDistinct({ user_id: S.userId })
      .from(S)
      .where(and(isNull(S.liftedAt), isNotNull(S.expiresAt), lte(S.expiresAt, at)))
      .limit(100);
    for (const r of results) await settleUser(env, r.user_id, at);
    settled += results.length;
    if (results.length < 100) break;
  }
  return settled;
}
/** 2,000 people a day; anyone left is settled the next day or when they sign in. */
const SETTLE_ROUNDS = 20;

/**
 * Cron (daily): ended sanctions are deleted. Account still exists: SANCTION_RETENTION after the end. Account deleted (the deletion
 * itself ends what was in force, docs/13 §0): DELETED_ACCOUNT_SANCTION_RETENTION after the later of the deletion and the end.
 * A sanction still in force (lifted_at IS NULL) is never deleted here. No audit row, no event, no standing change (the row is not in force).
 */
export async function purgeEndedSanctions(env: Env, at: number = now()): Promise<number> {
  const db = createDb(env.UNIAUTH_DB);
  const s = alias(accountSanctions, 's');
  const u = alias(users, 'u');
  const res = await db.delete(accountSanctions).where(
    and(
      isNotNull(S.liftedAt),
      sql`${S.id} IN ${db
        .select({ id: s.id })
        .from(s)
        .innerJoin(u, eq(u.id, s.userId))
        .where(
          and(
            isNotNull(s.liftedAt),
            sql`(${u.deletedAt} IS NULL AND ${s.liftedAt} < ${at - SANCTION_RETENTION}
                   OR ${u.deletedAt} IS NOT NULL AND GREATEST(${s.liftedAt}, ${u.deletedAt}) < ${at - DELETED_ACCOUNT_SANCTION_RETENTION})`,
          ),
        )}`,
    ),
  );
  return writtenRows(res);
}

/** Permanent bans in force whose last review (or start, when never reviewed) is older than BAN_REVIEW_INTERVAL. Staff only. */
export async function listBansDueForReview(env: Env, at: number = now()) {
  const lastLook = sql`COALESCE(${S.reviewedAt}, ${S.startsAt})`;
  const results = await createDb(env.UNIAUTH_DB)
    .select({
      id: S.id,
      user_id: S.userId,
      email: users.email,
      reason_code: S.reasonCode,
      starts_at: S.startsAt,
      reviewed_at: S.reviewedAt,
    })
    .from(S)
    .innerJoin(users, eq(users.id, S.userId))
    .where(and(eq(S.kind, 'ban'), isNull(S.liftedAt), isNull(users.deletedAt), sql`${lastLook} < ${at - BAN_REVIEW_INTERVAL}`))
    .orderBy(lastLook, S.id)
    .limit(200);
  return results.map((r) => ({
    id: r.id,
    userId: r.user_id,
    email: r.email,
    reasonCode: r.reason_code,
    startsAt: r.starts_at,
    reviewedAt: r.reviewed_at,
  }));
}

/**
 * Record that staff reviewed a permanent ban in force and decided to keep it. One batch: `reviewed_at` and an audit row
 * (`admin.sanction_reviewed`, detail: sanctionId only). Not a standing change: no version bump, no event.
 */
export async function reviewSanction(env: Env, actorId: string, sanctionId: string): Promise<void> {
  const at = now();
  const row = await sanctionRow(env, sanctionId);
  if (!row) throw new AppError('common.errNotFound');
  if (row.kind !== 'ban' || row.lifted_at !== null) throw new AppError('common.errConflict', { sanction: 'not_a_ban_in_force' });
  const db = createDb(env.UNIAUTH_DB);
  const results = await runBatch(db, [
    db
      .update(accountSanctions)
      .set({ reviewedAt: at })
      .where(and(eq(S.id, sanctionId), eq(S.kind, 'ban'), isNull(S.liftedAt))),
    (
      await auditStatement(env, {
        actorId,
        actorKind: 'admin',
        action: 'admin.sanction_reviewed',
        targetId: row.user_id,
        detail: { sanctionId, kind: row.kind },
      })
    ).statement,
  ]);
  if (writtenRows(results[0]) === 0) throw new AppError('common.errConflict', { sanction: 'not_a_ban_in_force' });
}

// ── staff actions ──

interface TargetRow {
  is_active: number;
  deleted_at: number | null;
  is_platform_admin: number;
  other_admins: number;
}
/** One sanction's owner, kind and whether it was lifted. */
async function sanctionRow(env: Env, sanctionId: string) {
  return createDb(env.UNIAUTH_DB)
    .select({ user_id: S.userId, kind: S.kind, lifted_at: S.liftedAt })
    .from(S)
    .where(eq(S.id, sanctionId))
    .then(firstRow);
}

async function readTarget(env: Env, id: string): Promise<TargetRow> {
  const o = alias(users, 'o');
  const row = await createDb(env.UNIAUTH_DB)
    .select({
      is_active: users.isActive,
      deleted_at: users.deletedAt,
      is_platform_admin: users.isPlatformAdmin,
      other_admins: sql<number>`${createDb(env.UNIAUTH_DB)
        .select({ n: count() })
        .from(o)
        .where(and(eq(o.isPlatformAdmin, 1), eq(o.isActive, 1), isNull(o.deletedAt), ne(o.id, id)))}`,
    })
    .from(users)
    .where(eq(users.id, id))
    .then(firstRow);
  if (!row || row.deleted_at !== null) throw new AppError('common.errNotFound');
  return row;
}

export interface CreateOptions {
  /** The audit action; the lock shortcut keeps its old name. */
  auditAction?: string;
}

/**
 * Put a sanction in force: the row, the account switched off (token_version up so every product session ends), every UniAuth
 * session revoked and the audit row — one batch. The event goes after the commit, by state transition: ok → locked is
 * `account.locked`, one more while already locked is `sanction.created`.
 */
export async function createSanction(env: Env, actorId: string, userId: string, input: SanctionInput, opts: CreateOptions = {}) {
  if (userId === actorId) throw new AppError('common.errConflict', { user: 'self' });
  const target = await readTarget(env, userId);
  // Never leave UniAuth without a working administrator (the guard revokeGrant has for the role).
  if (target.is_platform_admin === 1 && target.other_admins === 0) throw new AppError('admin.errLastPlatformAdmin');
  const at = now();
  if (input.kind === 'suspension') {
    const end = input.expiresAt ?? 0;
    if (end <= at + 60_000 || end > at + MAX_SUSPENSION) throw new AppError('common.errValidation', { expiresAt: 'out_of_range' });
  }
  const id = uuidv7(at);
  const wasLocked = target.is_active !== 1;
  const db = createDb(env.UNIAUTH_DB);
  const draft = wasLocked
    ? ({ type: 'sanction.created', userId, sanctionId: id, kind: input.kind } as const)
    : ({ type: 'account.locked', userId } as const);
  const intent = eventIntent(env, draft);
  await runBatch(db, [
    db.insert(accountSanctions).values({
      id,
      userId,
      kind: input.kind,
      reasonCode: input.reasonCode,
      publicNote: input.kind === 'security_lock' ? null : (input.publicNote ?? null),
      internalNote: input.internalNote ?? null,
      appealUrl: input.appealUrl ?? null,
      startsAt: at,
      expiresAt: input.expiresAt ?? null,
      createdBy: actorId,
      createdAt: at,
    }),
    // lock_reason holds the enumerated reason code only; the internal note lives in account_sanctions (users.ban / users.lock see it).
    db
      .update(users)
      .set({ isActive: 0, lockReason: input.reasonCode, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: at })
      .where(eq(users.id, userId)),
    db
      .update(authSessions)
      .set({ revokedAt: at })
      .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt))),
    // Neither note is written: the row has them.
    (
      await auditStatement(env, {
        actorId,
        actorKind: 'admin',
        action: opts.auditAction ?? 'admin.sanction_created',
        targetId: userId,
        detail: { sanctionId: id, kind: input.kind, reasonCode: input.reasonCode, expiresAt: input.expiresAt ?? null },
      })
    ).statement,
    ...intent.statements,
  ]);
  await publishEvent(env, draft, { intent });
  return { id };
}

export interface LiftOptions {
  auditAction?: string;
}

/** What the lift routes need to know before they check the right permission for the kind. */
export async function sanctionKindOf(env: Env, sanctionId: string): Promise<{ kind: SanctionKind; userId: string }> {
  const row = await createDb(env.UNIAUTH_DB).select({ kind: S.kind, user_id: S.userId }).from(S).where(eq(S.id, sanctionId)).then(firstRow);
  if (!row) throw new AppError('common.errNotFound');
  return { kind: row.kind, userId: row.user_id };
}

/**
 * End one sanction now. The account is switched on only when no other sanction is left in force (a ban lifted next to a still
 * active suspension leaves it locked). Event: `account.unlocked` when it opened, `sanction.lifted` when others remain.
 */
export async function liftSanction(env: Env, actorId: string, sanctionId: string, reason: string, opts: LiftOptions = {}): Promise<void> {
  const row = await sanctionRow(env, sanctionId);
  if (!row) throw new AppError('common.errNotFound');
  if (row.lifted_at !== null) throw new AppError('common.errConflict', { sanction: 'already_lifted' });
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  // The event's type depends on what the reopen statement does in this very batch, so both candidates are prepared and each one's
  // outbox rows are written only if the account really is open (`reopened`) or not, as the batch left it; the one that matches is sent.
  // Both only when this batch is the one that lifted it (a concurrent lift writes 0 rows and throws below).
  const ours = sql`EXISTS (SELECT 1 FROM account_sanctions WHERE id = ${sanctionId} AND lifted_at = ${at} AND lifted_by = ${actorId})`;
  const reopened = reopenedBy(row.user_id, at);
  const unlocked = eventIntent(env, { type: 'account.unlocked', userId: row.user_id }, { when: sql`${ours} AND ${reopened}` });
  const lifted = eventIntent(
    env,
    { type: 'sanction.lifted', userId: row.user_id, sanctionId },
    { when: sql`${ours} AND NOT (${reopened})` },
  );
  const results = await runBatch(db, [
    db
      .update(accountSanctions)
      .set({ liftedAt: at, liftedBy: actorId, liftReason: reason.slice(0, 300) })
      .where(and(eq(S.id, sanctionId), isNull(S.liftedAt))),
    reopenStatement(env, row.user_id, at),
    (
      await auditStatement(env, {
        actorId,
        actorKind: 'admin',
        action: opts.auditAction ?? 'admin.sanction_lifted',
        targetId: row.user_id,
        detail: { sanctionId, kind: row.kind },
      })
    ).statement,
    ...unlocked.statements,
    ...lifted.statements,
  ]);
  if (writtenRows(results[0]) === 0) throw new AppError('common.errConflict', { sanction: 'already_lifted' });
  const opened = writtenRows(results[1]) > 0;
  await publishEvent(
    env,
    opened ? { type: 'account.unlocked', userId: row.user_id } : { type: 'sanction.lifted', userId: row.user_id, sanctionId },
    { intent: opened ? unlocked : lifted },
  );
}

/** True inside a lift's batch once its reopen statement has switched the account on (it stamps `updated_at` with the batch's time). */
const reopenedBy = (userId: string, at: number) =>
  sql`EXISTS (SELECT 1 FROM users WHERE id = ${userId} AND is_active = 1 AND updated_at = ${at})`;

/**
 * The old "unlock" shortcut: lifts the security locks only (and an old-style lock that has no row). A ban or suspension stays: lifting
 * those takes `users.ban` and their own route.
 */
export async function unlockUser(env: Env, adminId: string, userId: string): Promise<void> {
  const user = await findById(env, userId);
  if (!user || user.deleted_at !== null) throw new AppError('common.errNotFound');
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  // The sanction ids this shortcut can lift are read first (the event names one), and the event's rows are written by the batch only
  // when what they say happened there (see `liftSanction`).
  const locks = await db
    .select({ id: S.id })
    .from(S)
    .where(and(eq(S.userId, userId), eq(S.kind, 'security_lock'), isNull(S.liftedAt)))
    .orderBy(S.id);
  const firstLock = locks[0]?.id;
  const reopened = reopenedBy(userId, at);
  const unlocked = eventIntent(env, { type: 'account.unlocked', userId }, { when: reopened });
  const liftedIntent = firstLock
    ? eventIntent(
        env,
        { type: 'sanction.lifted', userId, sanctionId: firstLock },
        {
          when: sql`NOT (${reopened}) AND EXISTS (SELECT 1 FROM account_sanctions WHERE id = ${firstLock} AND lifted_at = ${at} AND lifted_by = ${adminId})`,
        },
      )
    : null;
  const results = await runBatch(db, [
    db
      .update(accountSanctions)
      .set({ liftedAt: at, liftedBy: adminId, liftReason: 'unlocked' })
      .where(and(eq(S.userId, userId), eq(S.kind, 'security_lock'), isNull(S.liftedAt)))
      .returning({ id: S.id }),
    reopenStatement(env, userId, at),
    (await auditStatement(env, { actorId: adminId, actorKind: 'admin', action: 'admin.user_unlocked', targetId: userId })).statement,
    ...unlocked.statements,
    ...(liftedIntent?.statements ?? []),
  ]);
  const lifted = results[0][0]?.id;
  if (writtenRows(results[1]) > 0)
    return publishEvent(env, { type: 'account.unlocked', userId }, { intent: unlocked }).then(() => undefined);
  if (lifted && liftedIntent) {
    return publishEvent(env, { type: 'sanction.lifted', userId, sanctionId: firstLock as string }, { intent: liftedIntent }).then(
      () => undefined,
    );
  }
  // Nothing here could lift it. Still locked means a ban or suspension is in force: say so instead of answering "done".
  if ((await findById(env, userId))?.is_active !== 1) throw new AppError('common.errConflict', { user: 'locked_by_other_sanction' });
}

/** Switch the account back on (and end its product sessions) when no sanction is left in force; for a lift's batch. */
function reopenStatement(env: Env, userId: string, at: number) {
  const db = createDb(env.UNIAUTH_DB);
  return db
    .update(users)
    .set({ isActive: 1, lockReason: null, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: at })
    .where(
      and(
        eq(users.id, userId),
        eq(users.isActive, 0),
        isNull(users.deletedAt),
        notExists(
          db
            .select(one)
            .from(S)
            .where(and(eq(S.userId, userId), inForce(at))),
        ),
      ),
    );
}

export async function lockUser(env: Env, adminId: string, userId: string, reason: string): Promise<void> {
  await createSanction(
    env,
    adminId,
    userId,
    { kind: 'security_lock', reasonCode: 'security', internalNote: reason.slice(0, 200) },
    { auditAction: 'admin.user_locked' },
  );
}

/** Everything about a person's sanctions for staff (`users.read`): internal notes included, they are staff-only. */
export async function listSanctions(env: Env, userId: string) {
  const at = now();
  const results = await createDb(env.UNIAUTH_DB)
    .select({
      id: S.id,
      kind: S.kind,
      reason_code: S.reasonCode,
      public_note: S.publicNote,
      internal_note: S.internalNote,
      appeal_url: S.appealUrl,
      starts_at: S.startsAt,
      expires_at: S.expiresAt,
      created_by: S.createdBy,
      lifted_at: S.liftedAt,
      lifted_by: S.liftedBy,
      lift_reason: S.liftReason,
      created_at: S.createdAt,
      reviewed_at: S.reviewedAt,
    })
    .from(S)
    .where(eq(S.userId, userId))
    .orderBy(desc(S.createdAt), desc(S.id));
  return results.map((r) => ({
    id: r.id,
    kind: r.kind,
    reasonCode: r.reason_code,
    publicNote: r.public_note,
    internalNote: r.internal_note,
    appealUrl: r.appeal_url,
    startsAt: r.starts_at,
    expiresAt: r.expires_at,
    createdBy: r.created_by,
    liftedAt: r.lifted_at,
    liftedBy: r.lifted_by,
    liftReason: r.lift_reason,
    createdAt: r.created_at,
    reviewedAt: r.reviewed_at,
    inForce: r.lifted_at === null && r.starts_at <= at && (r.expires_at === null || r.expires_at > at),
  }));
}
