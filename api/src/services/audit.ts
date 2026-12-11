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

/** The INSERT of one audit row, not yet run: for a `db.batch` that must land together with the action it records. */
export async function auditStatement(env: Env, e: AuditInput): Promise<D1PreparedStatement> {
  return env.UNIAUTH_DB.prepare(
    'INSERT INTO audit_events (id, at, actor_id, actor_kind, client_id, action, target_id, ip_hash, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(
    uuidv7(),
    now(),
    e.actorId ?? null,
    e.actorKind,
    e.clientId ?? null,
    e.action,
    e.targetId ?? null,
    await ipHash(env, e.ip),
    e.detail ? JSON.stringify(e.detail) : null,
  );
}

/** Never put passwords, tokens or full addresses in `detail`. */
export async function audit(env: Env, e: AuditInput): Promise<void> {
  await (await auditStatement(env, e)).run();
}
