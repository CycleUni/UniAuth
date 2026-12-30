import { auditEvents, createDb } from '../db';
import type { Env } from '../env';
import { sha256Hex } from '../lib/crypto';
import { uuidv7 } from '../lib/ids';
import { now } from '../lib/time';

export interface AuditInput {
  actorId?: string | null;
  actorKind: 'user' | 'admin' | 'system' | 'client';
  clientId?: string;
  action: string;
  targetId?: string;
  /** The school the action was done in: what a school's administrators read (`GET /admin/audit`). */
  schoolId?: string;
  ip?: string;
  detail?: Record<string, unknown>;
}

/**
 * Keyed hash whose salt changes every week: enough to correlate one address's events within an incident (a week), not to follow a person
 * across weeks and not to recover the address. Weeks count from the epoch (a Thursday), so the boundary falls on a Thursday 00:00 UTC.
 * (It was daily; the privacy text in docs/13 says "a week".)
 */
export async function ipHash(env: Env, ip: string | undefined): Promise<string | null> {
  if (!ip) return null;
  const week = Math.floor(now() / (7 * 86_400_000));
  return (await sha256Hex(`${env.SECRET_KEY}:w${week}:${ip}`)).slice(0, 32);
}

/**
 * The INSERT of one audit row, not yet run: for a `db.batch` that must land together with the action it records. It comes wrapped in
 * `{ statement }` because a drizzle query is thenable: an async function that returned it bare would run it on the spot.
 */
export async function auditStatement(env: Env, e: AuditInput) {
  return { statement: auditInsert(env, e, await ipHash(env, e.ip)) };
}

function auditInsert(env: Env, e: AuditInput, ip: string | null) {
  return createDb(env.UNIAUTH_DB)
    .insert(auditEvents)
    .values({
      id: uuidv7(),
      at: now(),
      actorId: e.actorId ?? null,
      actorKind: e.actorKind,
      clientId: e.clientId ?? null,
      action: e.action,
      targetId: e.targetId ?? null,
      schoolId: e.schoolId ?? null,
      ipHash: ip,
      detailJson: e.detail ? JSON.stringify(e.detail) : null,
    });
}

/** Never put passwords, tokens or full addresses in `detail`. */
export async function audit(env: Env, e: AuditInput): Promise<void> {
  await (
    await auditStatement(env, e)
  ).statement;
}
