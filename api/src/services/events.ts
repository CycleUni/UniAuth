/**
 * UniAuth → product events (docs/02-rpc-api.md §5, docs/11-standing-sync.md §4, §6): one Queue per product, at-least-once and
 * unordered. Every event about a person carries that person's whole standing as the receiving product may know it, and its
 * version; a consumer applies it only when the version is greater than the one it holds, so a duplicate, a late or a re-sent
 * event does nothing and no event needs a lookup to be understood.
 *
 * A failed send never fails the action that caused it: products also read `getStanding` at every refresh, so an event is the fast
 * path, not the only one.
 *
 * Transactional outbox: the batch that changes the state also inserts one `event_outbox` row per recipient product (`eventIntent`,
 * `attempts = 0`). The row holds only the draft (type, userId and the few ids the type carries), never a snapshot: the snapshot is
 * assembled when the message is sent, by the fast path right after the commit or, when that did not happen (the Worker died, the
 * read failed, the queue refused), by `drainOutbox`, with the same eventId. A newer snapshot only has a newer version, so the
 * mirror never goes backwards. The fast path deletes the row once the queue accepted the message. A caller that has no batch to
 * join (or an event decided after it) gets the same row from `publishEvent` itself, written before anything can fail.
 */
import { armOutboxRetry } from '../durable-objects/OutboxRetry';
import { and, eq, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import { createDb, eventOutbox, rawStatement, runBatch, userProducts, type Statement } from '../db';
import type { Env } from '../env';
import { uuidv7 } from '../lib/ids';
import { DAY, MINUTE, SECOND, now } from '../lib/time';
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
  | { type: 'school.pii_cleared'; userId: string; clearedAt: number }
  /**
   * The person signed out everywhere in the account centre (logout-all): products end every session of theirs now
   * instead of at the next refresh. No standing snapshot (signing out changes no standing, and a snapshot version
   * gate could swallow it). Single-session sign-out does not send this: there is no product-session mapping.
   */
  | { type: 'account.signed_out'; userId: string; scope: 'all' }
  /**
   * Who may see the person's picture changed: a product that keeps a copy of the profile reads it again now. Carries the id alone:
   * no standing snapshot (nothing of the standing changed) and nothing of the profile.
   */
  | { type: 'profile.changed'; userId: string };

/** What `publishEvent` takes: everything but the batch-only event. */
export type PublishedDraft = Exclude<AuthEventDraft, { type: 'school.pii_cleared' }>;

/** Events about one person carry a snapshot (merge, the platform-wide events and `school.pii_cleared` do not). */
type WithStanding = Exclude<
  Extract<AuthEventDraft, { userId: string }>,
  { type: 'school.pii_cleared' | 'account.signed_out' | 'profile.changed' }
>;
export type AuthEvent = Exclude<AuthEventDraft, WithStanding> | (WithStanding & { standing: Standing });
export type AuthEventMessage = AuthEvent & { eventId: string; at: number; v: number };

/** Version of the message envelope (`v`). Additive changes keep it; a consumer ignores fields it does not know. A breaking change raises it. */
export const EVENT_SCHEMA_VERSION = 1;

const QUEUES = { unibooks: 'UNIAUTH_EVENTS_UNIBOOKS', unicou: 'UNIAUTH_EVENTS_UNICOU' } as const;

/** Event types that exist only with the standing snapshot (the old consumers ignore unknown types; in `legacy` mode they are not sent). */
const STANDING_ONLY = new Set<AuthEventDraft['type']>(['account.unlocked', 'sanction.created', 'sanction.lifted', 'standing.changed']);

/** About one person, told to the products that know them, but without a snapshot. */
type WithoutStanding = Extract<AuthEventDraft, { type: 'account.signed_out' | 'profile.changed' }>;
const userOnly = (e: AuthEventDraft): e is WithoutStanding => e.type === 'account.signed_out' || e.type === 'profile.changed';
const hasUser = (e: AuthEventDraft): e is WithStanding => 'userId' in e && !userOnly(e);

/** Products that must hear: the product a role belongs to, the products that know the person, or every product (platform events). */
function recipientsOf(event: AuthEventDraft, raw: StandingRaw | null, merged: string[]): Product[] {
  if (event.type === 'staff.changed') return [event.product];
  const names = userOnly(event)
    ? (raw?.products ?? merged)
    : !hasUser(event)
      ? event.type === 'account.merged'
        ? merged
        : Object.keys(QUEUES)
      : (raw?.products ?? []);
  return names.filter(isProduct);
}

/** The documents a product needs accepted come from its `clients` row (today the product's id); default to its id if the row is missing. */
const documentOf = (raw: StandingRaw, product: Product) => raw.clients.find((c) => c.id === product)?.consent_document ?? product;

/** Events that must reach the products however long the queue is down: they are never dropped for age (the 7-day purge skips them). */
const NEVER_EXPIRE = new Set<AuthEventDraft['type']>(['account.deleted', 'school.pii_cleared']);

/** What an outbox row of the first kind holds: the draft only. The other kind (a refused send's whole message, `school.pii_cleared`) is sent as is. */
interface IntentPayload {
  intent: 1;
  draft: PublishedDraft;
}

/** The message for one product. `raw` is the person's standing read just now (only for events that carry a snapshot). */
function messageFor(
  legacy: boolean,
  draft: AuthEventDraft,
  product: Product,
  raw: StandingRaw | null,
  eventId: string,
  at: number,
): AuthEventMessage {
  const base = { eventId, at, v: EVENT_SCHEMA_VERSION };
  if (legacy || !raw || !hasUser(draft)) return { ...draft, ...base } as AuthEventMessage;
  return { ...draft, standing: standingFor(raw, product, documentOf(raw, product)), ...base };
}

export interface PublishOptions {
  /**
   * Who to tell instead of reading `user_products`: for an event sent after the caller deleted that table's rows
   * (`account.deleted` removes them, and its batch hands back the list).
   */
  recipients?: readonly Product[];
  /** The outbox rows the caller's own batch wrote (`eventIntent`); without it `publishEvent` writes them first. */
  intent?: Pick<EventIntent, 'id' | 'at'>;
  /** Called with the snapshot already read for the event, so write-through RPCs avoid a second standing read. */
  onStanding?: (raw: StandingRaw) => void;
}

export interface EventIntent {
  id: string;
  at: number;
  /** Zero or one statement for the caller's `runBatch`: the outbox rows of this event, one per product that must hear. */
  statements: Statement[];
}

/**
 * The outbox rows for an event, to join the batch that changes the state (so the event exists exactly when the change does), then
 * `publishEvent(env, draft, { intent, recipients })` after it. Recipients: the explicit ones, the product of a staff role, every product
 * for a platform event, otherwise the products that know the person (`user_products`, read inside the same statement: a batch
 * that also removes that table's rows puts these statements before that delete, as `deleteAccount` does).
 */
export function eventIntent(
  env: Env,
  draft: PublishedDraft,
  opts: Pick<PublishOptions, 'recipients'> & {
    /**
     * A condition evaluated INSIDE the batch, after the statements before it: the rows are written only when it holds. For an event whose
     * existence depends on what an earlier statement of the same batch did (a lift that reopened the account, an update that matched);
     * the caller then publishes only when its own result check says the same.
     */
    when?: SQL;
  } = {},
): EventIntent {
  const at = now();
  const id = uuidv7(at);
  const none = { id, at, statements: [] };
  if (env.UA_STANDING === 'legacy' && STANDING_ONLY.has(draft.type)) return none;
  const db = createDb(env.UNIAUTH_DB);
  const payload = JSON.stringify({ intent: 1, draft } satisfies IntentPayload);
  const explicit =
    opts.recipients ??
    (draft.type === 'staff.changed'
      ? [draft.product]
      : !hasUser(draft) && draft.type !== 'account.merged' && !userOnly(draft)
        ? Object.keys(QUEUES).filter(isProduct)
        : null);
  if (explicit) {
    if (explicit.length === 0) return none;
    if (opts.when) {
      const products = sql.join(
        explicit.map((p) => sql`${p}`),
        sql`, `,
      );
      return {
        id,
        at,
        statements: [
          rawStatement(
            db,
            sql`INSERT INTO event_outbox (id, product, payload, attempts, created_at)
                SELECT ${id}::text, p, ${payload}::text, 0, ${at}::bigint FROM unnest(ARRAY[${products}]::text[]) AS p
                WHERE ${opts.when} ON CONFLICT DO NOTHING`,
          ),
        ],
      };
    }
    const rows = explicit.map((product) => ({ id, product, payload, attempts: 0, createdAt: at }));
    return { id, at, statements: [db.insert(eventOutbox).values(rows).onConflictDoNothing()] };
  }
  if (!hasUser(draft) && !userOnly(draft)) return none; // account.merged: two people; publishEvent writes its rows after reading who they share
  const names = sql.join(
    Object.keys(QUEUES).map((p) => sql`${p}`),
    sql`, `,
  );
  return {
    id,
    at,
    statements: [
      rawStatement(
        db,
        sql`INSERT INTO event_outbox (id, product, payload, attempts, created_at)
            SELECT ${id}::text, client_id, ${payload}::text, 0, ${at}::bigint FROM user_products
            WHERE user_id = ${draft.userId} AND client_id IN (${names})${opts.when ? sql` AND ${opts.when}` : sql``} ON CONFLICT DO NOTHING`,
      ),
    ],
  };
}

/**
 * Tell the products. Never throws and never fails the caller: whatever cannot be sent is logged and stays in the outbox (the rows are
 * written first, here or in the caller's batch), to be sent by the retry alarm or the daily cron.
 */
export async function publishEvent(env: Env, event: PublishedDraft, opts: PublishOptions = {}): Promise<string[]> {
  let intent = opts.intent;
  try {
    if (!intent) intent = await writeAhead(env, event, opts);
  } catch (e) {
    // Without the row there is only the fast path left, as before the outbox existed.
    console.error(`event ${event.type} not recorded`, e instanceof Error ? e.message : 'unknown');
  }
  try {
    return await publish(env, event, opts, intent);
  } catch (e) {
    console.error(`event ${event.type} not published`, e instanceof Error ? e.message : 'unknown');
    // The rows exist (attempts 0): make them due and ask for the retry now instead of waiting for the grace period.
    if (intent) await markFailed(env, intent.id, undefined).catch(() => undefined);
    await armOutboxRetry(env);
    return [];
  }
}

async function writeAhead(env: Env, event: PublishedDraft, opts: PublishOptions): Promise<EventIntent> {
  const recipients =
    opts.recipients ??
    (event.type === 'account.merged' ? (await productsOf(env, [event.fromUserId, event.toUserId])).filter(isProduct) : undefined);
  const intent = eventIntent(env, event, recipients ? { recipients } : {});
  const db = createDb(env.UNIAUTH_DB);
  await runBatch(db, intent.statements);
  return intent;
}

async function publish(
  env: Env,
  event: PublishedDraft,
  opts: PublishOptions,
  intent: Pick<EventIntent, 'id' | 'at'> | undefined,
): Promise<Product[]> {
  const legacy = env.UA_STANDING === 'legacy';
  if (legacy && STANDING_ONLY.has(event.type)) return [];
  const at = intent?.at ?? now();
  const eventId = intent?.id ?? uuidv7(at);
  let recipients: Product[];
  let raw: StandingRaw | null = null;
  if (!hasUser(event) && !userOnly(event)) {
    // Platform-wide, or a merge (two people, no snapshot): tell the products that know them.
    const merged = event.type === 'account.merged' ? await productsOf(env, [event.fromUserId, event.toUserId]) : [];
    recipients = recipientsOf(event, null, merged);
  } else if (userOnly(event)) {
    // Snapshot-less events only need the products that know the user.
    recipients = [...(opts.recipients ?? recipientsOf(event, null, await productsOf(env, [event.userId])))];
  } else {
    // One batch: the snapshot, the version it belongs to, every product's terms document, and who to tell.
    raw = await readStandingRaw(env, event.userId, { allClients: true, recipients: true });
    opts.onStanding?.(raw);
    recipients = [...(opts.recipients ?? recipientsOf(event, raw, []))];
  }
  const outcome = await sendTo(env, event, recipients, raw, eventId, at);
  await settle(env, [outcome]);
  return outcome.sent;
}

/**
 * `publishEvent` for several events about ONE person whose outbox rows the caller's batch wrote: one standing read for all of them, and
 * one delete of the rows whose messages the queues took. A row still goes only after its message was taken, so a crash
 * anywhere in between sends again (consumers deduplicate by `eventId`) and never loses one. Never throws.
 */
export async function publishEvents(
  env: Env,
  events: readonly { draft: WithStanding; intent: Pick<EventIntent, 'id' | 'at'> }[],
  opts: { onStanding?: (raw: StandingRaw) => void } = {},
): Promise<void> {
  const due = events.filter((e) => env.UA_STANDING !== 'legacy' || !STANDING_ONLY.has(e.draft.type));
  const [first] = due;
  if (!first) return;
  try {
    const raw = await readStandingRaw(env, first.draft.userId, { allClients: true, recipients: true });
    opts.onStanding?.(raw);
    const outcomes: Outcome[] = [];
    for (const { draft, intent } of due) outcomes.push(await sendTo(env, draft, recipientsOf(draft, raw, []), raw, intent.id, intent.at));
    await settle(env, outcomes);
  } catch (e) {
    console.error('events not published', e instanceof Error ? e.message : 'unknown');
    for (const { intent } of due) await markFailed(env, intent.id, undefined).catch(() => undefined);
    await armOutboxRetry(env);
  }
}

/** What the queues did with one event. */
interface Outcome {
  eventId: string;
  sent: Product[];
  failed: { product: Product; message: AuthEventMessage }[];
}

async function sendTo(
  env: Env,
  event: PublishedDraft,
  recipients: readonly Product[],
  raw: StandingRaw | null,
  eventId: string,
  at: number,
): Promise<Outcome> {
  const out: Outcome = { eventId, sent: [], failed: [] };
  for (const product of recipients) {
    const message = messageFor(env.UA_STANDING === 'legacy', event, product, raw, eventId, at);
    try {
      await env[QUEUES[product]].send(message);
      out.sent.push(product);
    } catch (e) {
      console.error(`event ${event.type} to ${product} failed`, e instanceof Error ? e.message : 'unknown');
      out.failed.push({ product, message });
    }
  }
  return out;
}

/**
 * The rows of the messages the queues took are done. The others are kept for a retry (a few minutes later, then backing off; the daily
 * cron as the last resort). If even that fails there is nothing more to try here; the products still reconcile at refresh.
 */
async function settle(env: Env, outcomes: readonly Outcome[]): Promise<void> {
  const o = eventOutbox;
  const done = outcomes.filter((x) => x.sent.length > 0);
  if (done.length > 0) {
    await createDb(env.UNIAUTH_DB)
      .delete(o)
      .where(or(...done.map((x) => and(eq(o.id, x.eventId), inArray(o.product, x.sent)))))
      .catch(() => undefined);
  }
  const refused = outcomes.filter((x) => x.failed.length > 0);
  for (const x of refused) await markFailed(env, x.eventId, x.failed).catch(() => undefined);
  if (refused.length > 0) await armOutboxRetry(env);
}

/**
 * A send did not happen: the rows become due for the drain (attempts >= 1). A product that had no row (it learned of the person
 * after the batch) gets one holding the message that failed.
 */
async function markFailed(env: Env, id: string, failed: { product: Product; message: AuthEventMessage }[] | undefined): Promise<void> {
  const o = eventOutbox;
  const db = createDb(env.UNIAUTH_DB);
  if (!failed) {
    await db
      .update(o)
      .set({ attempts: 1 })
      .where(and(eq(o.id, id), eq(o.attempts, 0)));
    return;
  }
  const at = now();
  await runBatch(
    db,
    failed.map((f) =>
      db
        .insert(o)
        .values({ id, product: f.product, payload: JSON.stringify(f.message), createdAt: at })
        .onConflictDoUpdate({ target: [o.id, o.product], set: { attempts: sql`GREATEST(${o.attempts}, 1)` } }),
    ),
  );
}

/** Products that keep a copy of campus addresses or student numbers (UniBooks `region_verifications`); UniCou has no school mirror. */
export const PII_MIRROR_PRODUCTS: readonly Product[] = ['unibooks'];
/** Queue.sendBatch takes at most 100 messages (and 256 KB); these are about 150 bytes each. */
const QUEUE_BATCH = 100;
/** Ids per lookup (one bound JSON array each), so a statement stays small however many people a sweep clears. */
const LOOKUP_CHUNK = 1000;

/** The id of a person's `school.pii_cleared` event for one sweep: the sweep's batch writes the outbox row under it, the send deletes it. */
export const piiEventId = (clearedAt: number, userId: string) => `pii-${clearedAt}-${userId}`;

/**
 * Outbox rows for `school.pii_cleared`, to run in the batch that clears the data and BEFORE its updates (the people to tell are
 * the ones the same condition selects; once cleared they no longer match). `personIds` is a select of user ids, e.g. built with the
 * clearing statement's own WHERE. One complete message per person that product knows; `publishPiiCleared` sends and deletes them.
 */
export function piiOutboxStatements(env: Env, clearedAt: number, personIds: SQL): Statement[] {
  const db = createDb(env.UNIAUTH_DB);
  const at = now();
  return PII_MIRROR_PRODUCTS.map((product) =>
    rawStatement(
      db,
      sql`INSERT INTO event_outbox (id, product, payload, attempts, created_at)
          SELECT DISTINCT 'pii-' || ${clearedAt}::text || '-' || p.user_id, p.client_id,
                 jsonb_build_object('type', 'school.pii_cleared', 'userId', p.user_id, 'clearedAt', ${clearedAt}::bigint,
                                    'eventId', 'pii-' || ${clearedAt}::text || '-' || p.user_id, 'at', ${at}::bigint, 'v', ${EVENT_SCHEMA_VERSION}::int)::text,
                 0, ${at}::bigint
          FROM user_products p WHERE p.client_id = ${product} AND p.user_id IN (${personIds}) ON CONFLICT DO NOTHING`,
    ),
  );
}

/**
 * Tell the products that hold school-data copies that these people's data was cleared (`school.pii_cleared`): one message per person,
 * only for people that product knows (`user_products`), sent with `sendBatch` (≤ 100 per call). The sweep's batch already wrote their
 * outbox rows (`piiOutboxStatements`); a sent message deletes its row, a refused batch leaves the rows for the drain. Never throws.
 * Returns how many messages were handed to a queue.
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
      const o = eventOutbox;
      for (let i = 0; i < known.length; i += QUEUE_BATCH) {
        const messages = known.slice(i, i + QUEUE_BATCH).map((userId): AuthEventMessage => ({
          type: 'school.pii_cleared',
          userId,
          clearedAt,
          eventId: piiEventId(clearedAt, userId),
          at,
          v: EVENT_SCHEMA_VERSION,
        }));
        try {
          await env[QUEUES[product]].sendBatch(messages.map((body) => ({ body })));
          sent += messages.length;
          await db
            .delete(o)
            .where(
              and(
                eq(o.product, product),
                inArray(
                  o.id,
                  messages.map((m) => m.eventId),
                ),
              ),
            )
            .catch(() => undefined);
        } catch (e) {
          console.error(`event school.pii_cleared to ${product} failed`, e instanceof Error ? e.message : 'unknown');
          // The rows are there already (the sweep's batch); a row that is not (a caller outside the sweep) is created with its message.
          await runBatch(
            db,
            messages.map((m) =>
              db
                .insert(o)
                .values({ id: m.eventId, product, payload: JSON.stringify(m), createdAt: at })
                .onConflictDoUpdate({ target: [o.id, o.product], set: { attempts: sql`GREATEST(${o.attempts}, 1)` } }),
            ),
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

async function productsOf(env: Env, userIds: string[]): Promise<string[]> {
  const rows = await createDb(env.UNIAUTH_DB)
    .selectDistinct({ client_id: userProducts.clientId })
    .from(userProducts)
    .where(inArray(userProducts.userId, userIds));
  return rows.map((r) => r.client_id);
}

const OUTBOX_MAX_AGE = 7 * DAY;
/** A row nobody has failed to send yet (attempts 0) is left to the fast path this long; after that the drain takes it (the Worker died). */
const FRESH_GRACE = 30 * SECOND;
/** How long a drain keeps a row it took; a drain that died releases it by this time. */
const CLAIM_LEASE = 5 * MINUTE;
const OUTBOX_ROUND = 100;

/** Send what the queues refused or the fast path never sent (daily cron, and the OutboxRetry alarm). Returns how many went out. */
export async function drainOutbox(env: Env): Promise<number> {
  return (await drainOutboxRound(env)).sent;
}

interface OutboxRow {
  id: string;
  product: Product;
  payload: string;
  created_at: number;
}

/** The kind of event an outbox row holds, for logs and for the never-expire rule. */
function typeOf(payload: string): string {
  try {
    const p = JSON.parse(payload) as { type?: string; draft?: { type?: string } };
    return p.draft?.type ?? p.type ?? 'unknown';
  } catch {
    return 'unreadable';
  }
}

/**
 * Rows older than OUTBOX_MAX_AGE are dropped, loudly: each is logged as an error with a metric line (`uniauth.outbox.expired`, one
 * per row, the thing to alert on) because it means a product never heard that event. `account.deleted` and `school.pii_cleared`
 * (the person's data must go from the products) are never dropped; they are logged every round (`uniauth.outbox.stuck`) instead.
 */
async function expireOld(env: Env, at: number): Promise<void> {
  const o = eventOutbox;
  const db = createDb(env.UNIAUTH_DB);
  const old = await db
    .select({ id: o.id, product: o.product, payload: o.payload, created_at: o.createdAt })
    .from(o)
    .where(lt(o.createdAt, at - OUTBOX_MAX_AGE))
    .limit(OUTBOX_ROUND);
  for (const row of old) {
    const type = typeOf(row.payload);
    const line = { eventId: row.id, product: row.product, type, ageDays: Math.floor((at - row.created_at) / DAY) };
    if (NEVER_EXPIRE.has(type as AuthEventDraft['type'])) {
      console.error(JSON.stringify({ metric: 'uniauth.outbox.stuck', ...line }));
      continue;
    }
    console.error(JSON.stringify({ metric: 'uniauth.outbox.expired', ...line }));
    await db.delete(o).where(and(eq(o.id, row.id), eq(o.product, row.product)));
  }
}

/**
 * Take up to one round of due rows for this drain: one UPDATE ... RETURNING over a `FOR UPDATE SKIP LOCKED` select, so two drains
 * at the same time (the alarm and the cron) get different rows, and a lease so a row stays taken after that statement commits.
 */
async function claim(env: Env, at: number, ignoreGrace: boolean): Promise<OutboxRow[]> {
  const grace = ignoreGrace ? sql`TRUE` : sql`(attempts >= 1 OR created_at < ${at - FRESH_GRACE})`;
  const rows = await createDb(env.UNIAUTH_DB).execute(sql`
    UPDATE event_outbox SET claimed_until = ${at + CLAIM_LEASE}
    WHERE (id, product) IN (
      SELECT id, product FROM event_outbox
      WHERE (claimed_until IS NULL OR claimed_until < ${at}) AND ${grace}
      ORDER BY created_at LIMIT ${OUTBOX_ROUND} FOR UPDATE SKIP LOCKED
    )
    RETURNING id, product, payload, created_at`);
  return [...rows] as unknown as OutboxRow[];
}

/** The message a row stands for: sent as stored, or (an intent) assembled now from the person's current standing. */
async function messageOf(env: Env, row: OutboxRow, standing: Map<string, StandingRaw>): Promise<AuthEventMessage | null> {
  const stored = JSON.parse(row.payload) as AuthEventMessage | IntentPayload;
  if (!('intent' in stored)) return stored;
  const legacy = env.UA_STANDING === 'legacy';
  const draft = stored.draft;
  if (legacy && STANDING_ONLY.has(draft.type)) return null;
  let raw: StandingRaw | null = null;
  if (!legacy && hasUser(draft)) {
    raw = standing.get(draft.userId) ?? null;
    if (!raw) {
      raw = await readStandingRaw(env, draft.userId, { allClients: true });
      standing.set(draft.userId, raw);
    }
  }
  return messageFor(legacy, draft, row.product, raw, row.id, row.created_at);
}

/** One round of `drainOutbox`; `pending` says whether anything is left to send (a send failed, or more than one round's worth). */
export async function drainOutboxRound(env: Env, opts: { ignoreGrace?: boolean } = {}): Promise<{ sent: number; pending: boolean }> {
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const o = eventOutbox;
  await expireOld(env, at);
  const rows = await claim(env, at, opts.ignoreGrace ?? false);
  const standing = new Map<string, StandingRaw>();
  let sent = 0;
  for (const row of rows) {
    try {
      const message = await messageOf(env, row, standing);
      if (message) await env[QUEUES[row.product]].send(message);
      await db.delete(o).where(and(eq(o.id, row.id), eq(o.product, row.product)));
      if (message) sent++;
    } catch (e) {
      console.error(`outbox event ${typeOf(row.payload)} to ${row.product} failed`, e instanceof Error ? e.message : 'unknown');
      await db
        .update(o)
        .set({ attempts: sql`${o.attempts} + 1`, claimedUntil: null })
        .where(and(eq(o.id, row.id), eq(o.product, row.product)));
    }
  }
  return { sent, pending: sent < rows.length || rows.length === OUTBOX_ROUND };
}
