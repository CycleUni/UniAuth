/**
 * UniAuth → product events (docs/02-rpc-api.md §5): one Queue per product, at-least-once, every message has an `eventId`
 * so the consumer can de-duplicate. A failed send never fails the action that caused it: the products also reconcile at
 * refresh (`checkSession`), so an event is the fast path, not the only one.
 */
import type { Env } from '../env';
import { uuidv7 } from '../lib/ids';
import { now } from '../lib/time';

export type AuthEvent =
  | { type: 'account.deleted'; userId: string }
  | { type: 'account.merged'; requestId: string; fromUserId: string; toUserId: string }
  | { type: 'account.locked'; userId: string }
  | { type: 'school.changed'; version: number }
  | { type: 'consent.changed'; document: string; version: string };

export type AuthEventMessage = AuthEvent & { eventId: string; at: number };

const QUEUES = { unibooks: 'UNIAUTH_EVENTS_UNIBOOKS', unicou: 'UNIAUTH_EVENTS_UNICOU' } as const;

/** Products that know the user (account events), or every product (platform events). */
async function recipients(env: Env, event: AuthEvent): Promise<(keyof typeof QUEUES)[]> {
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
    }
  }
  return sent;
}
