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
  ip?: string;
  detail?: Record<string, unknown>;
}

/** Daily-rotating keyed hash: enough to correlate one day's events, not to recover an address. */
export async function ipHash(env: Env, ip: string | undefined): Promise<string | null> {
  if (!ip) return null;
  const day = Math.floor(now() / 86_400_000);
  return (await sha256Hex(`${env.SECRET_KEY}:${day}:${ip}`)).slice(0, 32);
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
