/**
 * UniAuth → product events (docs/02-rpc-api.md §5, docs/11-standing-sync.md §4, §6): one Queue per product, at-least-once and
 * unordered. Every event about a person carries that person's whole standing as the receiving product may know it, and its
 * version; a consumer applies it only when the version is greater than the one it holds, so a duplicate, a late or a re-sent
 * event does nothing and no event needs a lookup to be understood.
 *
 * A failed send never fails the action that caused it: products also read `getStanding` at every refresh, so an event is the fast
 * path, not the only one. A send the queue refuses is kept in `event_outbox` and sent again by the cron (`drainOutbox`) with the
 * same eventId and the same (older) snapshot — its version is then simply not newer, and the mirror never goes backwards.
 */
import { armOutboxRetry } from '../durable-objects/OutboxRetry';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import { createDb, eventOutbox, runBatch, userProducts } from '../db';
import type { Env } from '../env';
import { uuidv7 } from '../lib/ids';
import { DAY, now } from '../lib/time';
import type { Restriction, Standing } from '../rpc/types';
import { isProduct, readStandingRaw, standingFor, type StandingRaw } from './standing';
import type { Product } from './staff';

export type SchoolMethod = 'email' | 'google' | 'staff' | 'student_id';

/** What a caller says happened. `publishEvent` adds the standing, the eventId and the time. */
export type AuthEventDraft =
  | { type: 'account.deleted'; userId: string }
  | { type: 'account.merged'; requestId: string; fromUserId: string; toUserId: string }
  /** ok → locked (any kind). */
  | { type: 'account.locked'; userId: string }
  /** locked → ok: the last sanction in force ended or was lifted. */
  | { type: 'account.unlocked'; userId: string }
  /** Already locked, one more sanction. */
  | { type: 'sanction.created'; userId: string; sanctionId: string; kind: Restriction['kind'] }
  /** One sanction lifted, others still in force. */
  | { type: 'sanction.lifted'; userId: string; sanctionId: string }
  /** Anything else that changed what products see: a staff passkey added or removed, a merge. */
  | { type: 'standing.changed'; userId: string; reason: 'passkey' | 'resync' }
  | { type: 'school.changed'; version: number }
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
  // A person's staff roles for one product changed (granted, revoked, account gone).
  | { type: 'staff.changed'; userId: string; product: Product }
  /** `publishedAt` is the ordering key: a late older event must not put an older current version back. */
  | { type: 'consent.changed'; document: string; version: string; publishedAt: number }
  /**
   * UniAuth cleared this person's campus address and student number after 90 days inactive (docs/06 §5.1): a product that keeps a
   * copy drops it. Carries NO personal data and no snapshot (it is not a standing change); sent only to `PII_MIRROR_PRODUCTS`, in
   * batches, by `publishPiiCleared` (never through `publishEvent`).
   */
  | { type: 'school.pii_cleared'; userId: string; clearedAt: number };

/** What `publishEvent` takes: everything but the batch-only event. */
export type PublishedDraft = Exclude<AuthEventDraft, { type: 'school.pii_cleared' }>;

/** Events about one person carry a snapshot (merge, the platform-wide events and `school.pii_cleared` do not). */
type WithStanding = Exclude<Extract<AuthEventDraft, { userId: string }>, { type: 'school.pii_cleared' }>;
export type AuthEvent = Exclude<AuthEventDraft, WithStanding> | (WithStanding & { standing: Standing });
export type AuthEventMessage = AuthEvent & { eventId: string; at: number };

const QUEUES = { unibooks: 'UNIAUTH_EVENTS_UNIBOOKS', unicou: 'UNIAUTH_EVENTS_UNICOU' } as const;

/** Event types that exist only with the standing snapshot (the old consumers ignore unknown types; in `legacy` mode they are not sent). */
const STANDING_ONLY = new Set<AuthEventDraft['type']>(['account.unlocked', 'sanction.created', 'sanction.lifted', 'standing.changed']);

const hasUser = (e: AuthEventDraft): e is WithStanding => 'userId' in e;

/** Products that must hear: the product a role belongs to, the products that know the person, or every product (platform events). */
function recipientsOf(event: AuthEventDraft, raw: StandingRaw | null, merged: string[]): Product[] {
  if (event.type === 'staff.changed') return [event.product];
  const names = !hasUser(event) ? (event.type === 'account.merged' ? merged : Object.keys(QUEUES)) : (raw?.products ?? []);
  return names.filter(isProduct);
}

/** The documents a product needs accepted come from its `clients` row (today the product's id); default to its id if the row is missing. */
const documentOf = (raw: StandingRaw, product: Product) => raw.clients.find((c) => c.id === product)?.consent_document ?? product;

export interface PublishOptions {
  /**
   * Who to tell instead of reading `user_products`: for an event sent after the caller deleted that table's rows
   * (`account.deleted` removes them, so the caller reads the list first).
   */
  recipients?: readonly Product[];
}

/**
 * Tell the products. Never throws and never fails the caller: whatever cannot be sent is logged (and kept in the outbox when the
 * queue refused it).
 */
export async function publishEvent(env: Env, event: PublishedDraft, opts: PublishOptions = {}): Promise<string[]> {
  try {
    return await publish(env, event, opts);
  } catch (e) {
    console.error(`event ${event.type} not published`, e instanceof Error ? e.message : 'unknown');
    return [];
  }
}

async function publish(env: Env, event: PublishedDraft, opts: PublishOptions): Promise<string[]> {
  const legacy = env.UA_STANDING === 'legacy';
  if (legacy && STANDING_ONLY.has(event.type)) return [];
  const at = now();
  const eventId = uuidv7(at);
  const sent: string[] = [];
  const send = async (product: Product, message: AuthEventMessage) => {
    try {
      await env[QUEUES[product]].send(message);
      sent.push(product);
    } catch (e) {
      console.error(`event ${event.type} to ${product} failed`, e instanceof Error ? e.message : 'unknown');
      // Kept for a retry (a few minutes later, then backing off; the daily cron as the last resort). If even that fails there is
      // nothing more to try here; the products still reconcile at refresh.
      await outboxInsert(env, eventId, product, JSON.stringify(message), at)
        .then(() => armOutboxRetry(env))
        .catch(() => undefined);
    }
  };

  if (!hasUser(event)) {
    // Platform-wide, or a merge (two people, no snapshot): tell the products that know them.
    const merged = event.type === 'account.merged' ? await productsOf(env, [event.fromUserId, event.toUserId]) : [];
    for (const product of recipientsOf(event, null, merged)) await send(product, { ...event, eventId, at });
    return sent;
  }

  // One batch: the snapshot, the version it belongs to, every product's terms document, and who to tell.
  const raw = await readStandingRaw(env, event.userId, { allClients: true, recipients: true });
  for (const product of opts.recipients ?? recipientsOf(event, raw, [])) {
    if (legacy) {
      await send(product, { ...event, eventId, at } as AuthEventMessage);
      continue;
    }
    await send(product, { ...event, standing: standingFor(raw, product, documentOf(raw, product)), eventId, at });
  }
  return sent;
}

/** Products that keep a copy of campus addresses or student numbers (UniBooks `region_verifications`); UniCou has no school mirror. */
const PII_MIRROR_PRODUCTS: readonly Product[] = ['unibooks'];
/** Queue.sendBatch takes at most 100 messages (and 256 KB); these are about 150 bytes each. */
const QUEUE_BATCH = 100;
/** Ids per lookup (one bound JSON array each), so a statement stays small however many people a sweep clears. */
const LOOKUP_CHUNK = 1000;

/**
 * Tell the products that hold school-data copies that these people's data was cleared (`school.pii_cleared`): one message per person,
 * only for people that product knows (`user_products`), sent with `sendBatch` (≤ 100 per call); whatever the queue refuses goes to the
 * outbox in one batch. Never throws. Returns how many messages were handed to a queue.
 */
export async function publishPiiCleared(env: Env, userIds: readonly string[], clearedAt: number): Promise<number> {
  let sent = 0;
  try {
    if (userIds.length === 0) return 0;
    const at = now();
    for (const product of PII_MIRROR_PRODUCTS) {
      const chunks: string[][] = [];
      for (let i = 0; i < userIds.length; i += LOOKUP_CHUNK) chunks.push(userIds.slice(i, i + LOOKUP_CHUNK));
      const db = createDb(env.UNIAUTH_DB);
      const p = userProducts;
      const lookups = (await runBatch(
        db,
        chunks.map((ids) =>
          db
            .select({ user_id: p.userId })
            .from(p)
            .where(and(eq(p.clientId, product), sql`${p.userId} IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`)),
        ),
      )) as { user_id: string }[][];
      const known = lookups.flatMap((rows) => rows.map((x) => x.user_id));
      for (let i = 0; i < known.length; i += QUEUE_BATCH) {
        const messages = known
          .slice(i, i + QUEUE_BATCH)
          .map((userId): AuthEventMessage => ({ type: 'school.pii_cleared', userId, clearedAt, eventId: uuidv7(at), at }));
        try {
          await env[QUEUES[product]].sendBatch(messages.map((body) => ({ body })));
          sent += messages.length;
        } catch (e) {
          console.error(`event school.pii_cleared to ${product} failed`, e instanceof Error ? e.message : 'unknown');
          await runBatch(
            db,
            messages.map((m) => outboxInsert(env, m.eventId, product, JSON.stringify(m), at)),
          )
            .then(() => armOutboxRetry(env))
            .catch(() => undefined);
        }
      }
    }
  } catch (e) {
    console.error('event school.pii_cleared not published', e instanceof Error ? e.message : 'unknown');
  }
  return sent;
}

/** INSERT OR IGNORE: the same event to the same product is kept once. */
function outboxInsert(env: Env, id: string, product: Product, payload: string, at: number) {
  return createDb(env.UNIAUTH_DB).insert(eventOutbox).values({ id, product, payload, createdAt: at }).onConflictDoNothing();
}

async function productsOf(env: Env, userIds: string[]): Promise<string[]> {
  const rows = await createDb(env.UNIAUTH_DB)
    .selectDistinct({ client_id: userProducts.clientId })
    .from(userProducts)
    .where(inArray(userProducts.userId, userIds));
  return rows.map((r) => r.client_id);
}

const OUTBOX_MAX_AGE = 7 * DAY;

/** Send what the queues refused earlier (daily cron, and the OutboxRetry alarm). Returns how many went out. */
export async function drainOutbox(env: Env): Promise<number> {
  return (await drainOutboxRound(env)).sent;
}

/** One round of `drainOutbox`; `pending` says whether anything is left to send (a send failed, or more than one round's worth). */
export async function drainOutboxRound(env: Env): Promise<{ sent: number; pending: boolean }> {
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const o = eventOutbox;
  await db.delete(o).where(lt(o.createdAt, at - OUTBOX_MAX_AGE));
  const results = await db
    .select({ id: o.id, product: o.product, payload: o.payload })
    .from(o)
    .orderBy(asc(o.createdAt))
    .limit(OUTBOX_ROUND);
  let sent = 0;
  for (const row of results) {
    try {
      await env[QUEUES[row.product]].send(JSON.parse(row.payload) as AuthEventMessage);
      await db.delete(o).where(and(eq(o.id, row.id), eq(o.product, row.product)));
      sent++;
    } catch {
      await db
        .update(o)
        .set({ attempts: sql`${o.attempts} + 1` })
        .where(and(eq(o.id, row.id), eq(o.product, row.product)));
    }
  }
  return { sent, pending: sent < results.length || results.length === OUTBOX_ROUND };
}

const OUTBOX_ROUND = 100;
