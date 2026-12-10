/**
 * UniAuth → product events (docs/02-rpc-api.md §5): one Queue per product, at-least-once, every message has an `eventId`
 * so the consumer can de-duplicate. A failed send never fails the action that caused it: the products also reconcile at
 * refresh (`checkSession`), so an event is the fast path, not the only one. A send the queue refuses is kept in
 * `event_outbox` and sent again by the cron (`drainOutbox`) with the same eventId, until it works or is a week old.
 */
import type { Env } from '../env';
import { uuidv7 } from '../lib/ids';
import { DAY, now } from '../lib/time';

export type SchoolMethod = 'email' | 'google' | 'staff' | 'student_id';

export type AuthEvent =
  | { type: 'account.deleted'; userId: string }
  | { type: 'account.merged'; requestId: string; fromUserId: string; toUserId: string }
  | { type: 'account.locked'; userId: string }
  | { type: 'school.changed'; version: number }
  // Per-user school state (docs/06-school-verification.md §8). Signals only: the consumer re-reads `getSchoolStatus`.
  | {
      type: 'school.verified';
      userId: string;
      regionCode: string;
      schoolId: string;
      method: SchoolMethod;
      verifiedAt: number;
      expiresAt: number | null;
    }
  | { type: 'school.verification_revoked'; userId: string; regionCode: string; schoolId: string; reason: 'unbound' | 'admin' }
  | { type: 'school.declared'; userId: string; regionCode: string; schoolId: string | null }
  | {
      type: 'school.student_id_decided';
      userId: string;
      regionCode: string;
      requestId: string;
      status: 'approved' | 'rejected';
      rejectReason?: string;
    }
  // A person's staff roles for one product changed (granted, revoked, account gone): drop any cached scopes and ask `getStaffScopes` again.
  | { type: 'staff.changed'; userId: string; product: 'unibooks' | 'unicou' }
  | { type: 'consent.changed'; document: string; version: string };

export type AuthEventMessage = AuthEvent & { eventId: string; at: number };

const QUEUES = { unibooks: 'UNIAUTH_EVENTS_UNIBOOKS', unicou: 'UNIAUTH_EVENTS_UNICOU' } as const;

/** Products that know the user (account events), or every product (platform events). */
async function recipients(env: Env, event: AuthEvent): Promise<(keyof typeof QUEUES)[]> {
  // Roles belong to one product: only that product hears about them (and it need not have seen the person yet).
  if (event.type === 'staff.changed') return [event.product];
  const userIds = 'userId' in event ? [event.userId] : 'fromUserId' in event ? [event.fromUserId, event.toUserId] : [];
  if (userIds.length === 0) return Object.keys(QUEUES) as (keyof typeof QUEUES)[];
  const marks = userIds.map(() => '?').join(',');
  const { results } = await env.UNIAUTH_DB.prepare(`SELECT DISTINCT client_id FROM user_products WHERE user_id IN (${marks})`)
    .bind(...userIds)
    .all<{ client_id: string }>();
  return results.map((r) => r.client_id).filter((c): c is keyof typeof QUEUES => c in QUEUES);
}

export async function publishEvent(env: Env, event: AuthEvent): Promise<string[]> {
  const message: AuthEventMessage = { ...event, eventId: uuidv7(), at: now() };
  const sent: string[] = [];
  for (const product of await recipients(env, event)) {
    try {
      await env[QUEUES[product]].send(message);
      sent.push(product);
    } catch (e) {
      console.error(`event ${event.type} to ${product} failed`, e instanceof Error ? e.message : 'unknown');
      await env.UNIAUTH_DB.prepare('INSERT OR IGNORE INTO event_outbox (id, product, payload, created_at) VALUES (?, ?, ?, ?)')
        .bind(message.eventId, product, JSON.stringify(message), message.at)
        .run()
        .catch(() => undefined); // nothing more to try here; the products still reconcile at refresh
    }
  }
  return sent;
}

const OUTBOX_MAX_AGE = 7 * DAY;

/** Cron: send what the queues refused earlier. Returns how many went out. */
export async function drainOutbox(env: Env): Promise<number> {
  const at = now();
  await env.UNIAUTH_DB.prepare('DELETE FROM event_outbox WHERE created_at < ?')
    .bind(at - OUTBOX_MAX_AGE)
    .run();
  const { results } = await env.UNIAUTH_DB.prepare('SELECT id, product, payload FROM event_outbox ORDER BY created_at LIMIT 100').all<{
    id: string;
    product: keyof typeof QUEUES;
    payload: string;
  }>();
  let sent = 0;
  for (const row of results) {
    try {
      await env[QUEUES[row.product]].send(JSON.parse(row.payload) as AuthEventMessage);
      await env.UNIAUTH_DB.prepare('DELETE FROM event_outbox WHERE id = ? AND product = ?').bind(row.id, row.product).run();
      sent++;
    } catch {
      await env.UNIAUTH_DB.prepare('UPDATE event_outbox SET attempts = attempts + 1 WHERE id = ? AND product = ?')
        .bind(row.id, row.product)
        .run();
    }
  }
  return sent;
}
