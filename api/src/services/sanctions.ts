/**
 * Platform-level sanctions (docs/08-account-boundary.md §C, decisions C0–C5; migration 0012).
 * `users.is_active` stays the materialised "no sanction in force" flag that every existing check reads; this module keeps it true:
 * 0 while any sanction is in force, 1 again only when none is left (and the account is not deleted).
 *
 * Expiry (suspension) never sends an event: the snapshot carries `restriction.expiresAt` and products lift by their own clock.
 * UniAuth settles it lazily (when a person tries to sign in) and by cron (`settleExpired`), which only marks rows and flips the flag.
 */
import { z } from 'zod';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { DAY, now } from '../lib/time';
import type { Restriction } from '../rpc/types';
import { auditStatement } from './audit';
import { publishEvent } from './events';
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
const IN_FORCE = 'lifted_at IS NULL AND starts_at <= ?2 AND (expires_at IS NULL OR expires_at > ?2)';

/**
 * Called where a sign-in meets `is_active = 0`. Throws what the person may be told: `auth.errAccountRestricted` with the public
 * reason when a sanction is in force, plain `auth.errAccountDisabled` otherwise (an old-style lock, a deleted or merged account).
 * When the only sanctions left are ones that have ended and nothing settled them yet, it settles them and returns (the account is
 * fine): `user.is_active` is updated so the caller carries on.
 */
export async function refuseIfRestricted(env: Env, user: { id: string; is_active: number }): Promise<void> {
  if (user.is_active === 1) return;
  const at = now();
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT kind, reason_code, public_note, appeal_url, starts_at, expires_at FROM account_sanctions WHERE user_id = ?1 AND ${IN_FORCE}`,
  )
    .bind(user.id, at)
    .all<ActiveRow>();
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
  const ended = 'user_id = ?1 AND lifted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?2';
  const results = await env.UNIAUTH_DB.batch([
    // The audit row first: it looks at the rows the next statement marks.
    env.UNIAUTH_DB.prepare(
      `INSERT INTO audit_events (id, at, actor_id, actor_kind, action, target_id, detail_json)
       SELECT ?3, ?2, NULL, 'system', 'admin.sanction_expired', ?1, '{"kind":"suspension"}'
       WHERE EXISTS (SELECT 1 FROM account_sanctions WHERE ${ended})`,
    ).bind(userId, at, uuidv7(at)),
    env.UNIAUTH_DB.prepare(`UPDATE account_sanctions SET lifted_at = expires_at, lift_reason = 'expired' WHERE ${ended}`).bind(userId, at),
    env.UNIAUTH_DB.prepare(
      `UPDATE users SET is_active = 1, lock_reason = NULL, updated_at = ?2
       WHERE id = ?1 AND is_active = 0 AND deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM account_sanctions WHERE user_id = ?1 AND lifted_at IS NULL)
         AND EXISTS (SELECT 1 FROM account_sanctions WHERE user_id = ?1 AND lift_reason = 'expired')`,
    ).bind(userId, at),
  ]);
  return (results[2]?.meta.changes ?? 0) > 0;
}

/** Cron (every 10 minutes): settle everyone whose suspension has ended. Returns how many people. */
export async function settleExpired(env: Env, at: number = now()): Promise<number> {
  const { results } = await env.UNIAUTH_DB.prepare(
    'SELECT DISTINCT user_id FROM account_sanctions WHERE lifted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ? LIMIT 100',
  )
    .bind(at)
    .all<{ user_id: string }>();
  for (const r of results) await settleUser(env, r.user_id, at);
  return results.length;
}

/**
 * Cron (daily): ended sanctions are deleted. Account still exists: SANCTION_RETENTION after the end. Account deleted (the deletion
 * itself ends what was in force, docs/13 §0): DELETED_ACCOUNT_SANCTION_RETENTION after the later of the deletion and the end.
 * A sanction still in force (lifted_at IS NULL) is never deleted here. No audit row, no event, no standing change (the row is not in force).
 */
export async function purgeEndedSanctions(env: Env, at: number = now()): Promise<number> {
  const res = await env.UNIAUTH_DB.prepare(
    `DELETE FROM account_sanctions WHERE lifted_at IS NOT NULL AND id IN (
       SELECT s.id FROM account_sanctions s JOIN users u ON u.id = s.user_id
       WHERE s.lifted_at IS NOT NULL
         AND (u.deleted_at IS NULL AND s.lifted_at < ?1
              OR u.deleted_at IS NOT NULL AND MAX(s.lifted_at, u.deleted_at) < ?2))`,
  )
    .bind(at - SANCTION_RETENTION, at - DELETED_ACCOUNT_SANCTION_RETENTION)
    .run();
  return res.meta.changes;
}

/** Permanent bans in force whose last review (or start, when never reviewed) is older than BAN_REVIEW_INTERVAL. Staff only. */
export async function listBansDueForReview(env: Env, at: number = now()) {
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT s.id, s.user_id, u.email, s.reason_code, s.starts_at, s.reviewed_at
     FROM account_sanctions s JOIN users u ON u.id = s.user_id
     WHERE s.kind = 'ban' AND s.lifted_at IS NULL AND u.deleted_at IS NULL AND COALESCE(s.reviewed_at, s.starts_at) < ?
     ORDER BY COALESCE(s.reviewed_at, s.starts_at), s.id LIMIT 200`,
  )
    .bind(at - BAN_REVIEW_INTERVAL)
    .all<{ id: string; user_id: string; email: string; reason_code: string; starts_at: number; reviewed_at: number | null }>();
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
  const row = await env.UNIAUTH_DB.prepare('SELECT user_id, kind, lifted_at FROM account_sanctions WHERE id = ?')
    .bind(sanctionId)
    .first<{ user_id: string; kind: SanctionKind; lifted_at: number | null }>();
  if (!row) throw new AppError('common.errNotFound');
  if (row.kind !== 'ban' || row.lifted_at !== null) throw new AppError('common.errConflict', { sanction: 'not_a_ban_in_force' });
  const results = await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare("UPDATE account_sanctions SET reviewed_at = ? WHERE id = ? AND kind = 'ban' AND lifted_at IS NULL").bind(
      at,
      sanctionId,
    ),
    await auditStatement(env, {
      actorId,
      actorKind: 'admin',
      action: 'admin.sanction_reviewed',
      targetId: row.user_id,
      detail: { sanctionId, kind: row.kind },
    }),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) throw new AppError('common.errConflict', { sanction: 'not_a_ban_in_force' });
}

// ── staff actions ──

interface TargetRow {
  is_active: number;
  deleted_at: number | null;
  is_platform_admin: number;
  other_admins: number;
}
async function readTarget(env: Env, id: string): Promise<TargetRow> {
  const row = await env.UNIAUTH_DB.prepare(
    `SELECT is_active, deleted_at, is_platform_admin,
            (SELECT COUNT(*) FROM users o WHERE o.is_platform_admin = 1 AND o.is_active = 1 AND o.deleted_at IS NULL AND o.id != ?1) AS other_admins
     FROM users WHERE id = ?1`,
  )
    .bind(id)
    .first<TargetRow>();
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
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare(
      `INSERT INTO account_sanctions (id, user_id, kind, reason_code, public_note, internal_note, appeal_url, starts_at, expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      userId,
      input.kind,
      input.reasonCode,
      input.kind === 'security_lock' ? null : (input.publicNote ?? null),
      input.internalNote ?? null,
      input.appealUrl ?? null,
      at,
      input.expiresAt ?? null,
      actorId,
      at,
    ),
    env.UNIAUTH_DB.prepare(
      // lock_reason holds the enumerated reason code only; the internal note lives in account_sanctions (users.ban / users.lock see it).
      'UPDATE users SET is_active = 0, lock_reason = ?, token_version = token_version + 1, updated_at = ? WHERE id = ?',
    ).bind(input.reasonCode, at, userId),
    env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(at, userId),
    // Neither note is written: the row has them.
    await auditStatement(env, {
      actorId,
      actorKind: 'admin',
      action: opts.auditAction ?? 'admin.sanction_created',
      targetId: userId,
      detail: { sanctionId: id, kind: input.kind, reasonCode: input.reasonCode, expiresAt: input.expiresAt ?? null },
    }),
  ]);
  await publishEvent(
    env,
    wasLocked ? { type: 'sanction.created', userId, sanctionId: id, kind: input.kind } : { type: 'account.locked', userId },
  );
  return { id };
}

export interface LiftOptions {
  auditAction?: string;
}

/** What the lift routes need to know before they check the right permission for the kind. */
export async function sanctionKindOf(env: Env, sanctionId: string): Promise<{ kind: SanctionKind; userId: string }> {
  const row = await env.UNIAUTH_DB.prepare('SELECT kind, user_id FROM account_sanctions WHERE id = ?').bind(sanctionId).first<{
    kind: SanctionKind;
    user_id: string;
  }>();
  if (!row) throw new AppError('common.errNotFound');
  return { kind: row.kind, userId: row.user_id };
}

/**
 * End one sanction now. The account is switched on only when no other sanction is left in force (a ban lifted next to a still
 * active suspension leaves it locked). Event: `account.unlocked` when it opened, `sanction.lifted` when others remain.
 */
export async function liftSanction(env: Env, actorId: string, sanctionId: string, reason: string, opts: LiftOptions = {}): Promise<void> {
  const row = await env.UNIAUTH_DB.prepare('SELECT user_id, kind, lifted_at FROM account_sanctions WHERE id = ?')
    .bind(sanctionId)
    .first<{ user_id: string; kind: SanctionKind; lifted_at: number | null }>();
  if (!row) throw new AppError('common.errNotFound');
  if (row.lifted_at !== null) throw new AppError('common.errConflict', { sanction: 'already_lifted' });
  const at = now();
  const results = await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare(
      'UPDATE account_sanctions SET lifted_at = ?2, lifted_by = ?3, lift_reason = ?4 WHERE id = ?1 AND lifted_at IS NULL',
    ).bind(sanctionId, at, actorId, reason.slice(0, 300)),
    env.UNIAUTH_DB.prepare(
      `UPDATE users SET is_active = 1, lock_reason = NULL, token_version = token_version + 1, updated_at = ?2
       WHERE id = ?1 AND is_active = 0 AND deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM account_sanctions WHERE user_id = ?1 AND ${IN_FORCE})`,
    ).bind(row.user_id, at),
    await auditStatement(env, {
      actorId,
      actorKind: 'admin',
      action: opts.auditAction ?? 'admin.sanction_lifted',
      targetId: row.user_id,
      detail: { sanctionId, kind: row.kind },
    }),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) throw new AppError('common.errConflict', { sanction: 'already_lifted' });
  const opened = (results[1]?.meta.changes ?? 0) > 0;
  await publishEvent(
    env,
    opened ? { type: 'account.unlocked', userId: row.user_id } : { type: 'sanction.lifted', userId: row.user_id, sanctionId },
  );
}

/**
 * The old "unlock" shortcut: lifts the security locks only (and an old-style lock that has no row). A ban or suspension stays: lifting
 * those takes `users.ban` and their own route.
 */
export async function unlockUser(env: Env, adminId: string, userId: string): Promise<void> {
  const user = await findById(env, userId);
  if (!user || user.deleted_at !== null) throw new AppError('common.errNotFound');
  const at = now();
  const results = await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare(
      `UPDATE account_sanctions SET lifted_at = ?2, lifted_by = ?3, lift_reason = 'unlocked'
       WHERE user_id = ?1 AND kind = 'security_lock' AND lifted_at IS NULL RETURNING id`,
    ).bind(userId, at, adminId),
    env.UNIAUTH_DB.prepare(
      `UPDATE users SET is_active = 1, lock_reason = NULL, token_version = token_version + 1, updated_at = ?2
       WHERE id = ?1 AND is_active = 0 AND deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM account_sanctions WHERE user_id = ?1 AND ${IN_FORCE})`,
    ).bind(userId, at),
    await auditStatement(env, { actorId: adminId, actorKind: 'admin', action: 'admin.user_unlocked', targetId: userId }),
  ]);
  const lifted = (results[0]?.results[0] as { id: string } | undefined)?.id;
  if ((results[1]?.meta.changes ?? 0) > 0) return publishEvent(env, { type: 'account.unlocked', userId }).then(() => undefined);
  if (lifted) return publishEvent(env, { type: 'sanction.lifted', userId, sanctionId: lifted }).then(() => undefined);
  // Nothing here could lift it. Still locked means a ban or suspension is in force: say so instead of answering "done".
  if ((await findById(env, userId))?.is_active !== 1) throw new AppError('common.errConflict', { user: 'locked_by_other_sanction' });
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
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT id, kind, reason_code, public_note, internal_note, appeal_url, starts_at, expires_at, created_by, lifted_at, lifted_by, lift_reason, created_at, reviewed_at
     FROM account_sanctions WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
  )
    .bind(userId)
    .all<{
      id: string;
      kind: SanctionKind;
      reason_code: string;
      public_note: string | null;
      internal_note: string | null;
      appeal_url: string | null;
      starts_at: number;
      expires_at: number | null;
      created_by: string | null;
      lifted_at: number | null;
      lifted_by: string | null;
      lift_reason: string | null;
      created_at: number;
      reviewed_at: number | null;
    }>();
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
