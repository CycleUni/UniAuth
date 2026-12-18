import { env } from 'cloudflare:workers';
import postgres from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDb, runBatch, users } from '../src/db';
import { DAY } from '../src/lib/time';
import { drainOutboxRound, eventIntent, publishEvent, type AuthEventMessage } from '../src/services/events';
import { seedUser } from './helpers';
import { d1 } from './pg';

// Transactional outbox: the event row is written with the state change, holds the draft only, and is sent (snapshot assembled then)
// by the drain when the fast path never ran.
function spyQueues() {
  const sent: AuthEventMessage[] = [];
  const ok = (m: unknown) => {
    sent.push(m as AuthEventMessage);
    return Promise.resolve({ metadata: {} } as never);
  };
  vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockImplementation(ok);
  vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockImplementation(ok);
  return sent;
}
const know = (id: string, product: string) =>
  d1.prepare('INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, 1, 1)').bind(id, product).run();
const rowsOf = async (id: string) =>
  (
    await d1
      .prepare('SELECT id, product, payload, attempts FROM event_outbox WHERE id = ? ORDER BY product')
      .bind(id)
      .all<{ id: string; product: string; payload: string; attempts: number }>()
  ).results;
const insertRow = (id: string, product: string, payload: object, createdAt: number, attempts = 1) =>
  d1
    .prepare('INSERT INTO event_outbox (id, product, payload, attempts, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, product, JSON.stringify(payload), attempts, createdAt)
    .run();

describe('transactional outbox', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a crash between the commit and the publish loses nothing: the drain sends the event, with a snapshot read at send time', async () => {
    const sent = spyQueues();
    const id = await seedUser({ email: 'crash@example.com' });
    await know(id, 'unicou');
    // The state change and the outbox row in one batch ... and then the Worker "dies": publishEvent is never called.
    const draft = { type: 'account.locked', userId: id } as const;
    const intent = eventIntent(env, draft);
    const db = createDb(env.UNIAUTH_DB);
    await runBatch(db, [db.update(users).set({ isActive: 0, lockReason: 'security' }).where(eq(users.id, id)), ...intent.statements]);
    const [row] = await rowsOf(intent.id);
    expect(row).toMatchObject({ product: 'unicou', attempts: 0 });
    expect(JSON.parse(row?.payload ?? '')).toEqual({ intent: 1, draft }); // the draft only, no snapshot
    expect(sent).toHaveLength(0);

    // Fresh rows are left to the fast path for a moment ...
    expect((await drainOutboxRound(env)).sent).toBe(0);
    // ... then the daily cron / the alarm picks them up.
    await d1.prepare('UPDATE event_outbox SET created_at = created_at - 600000 WHERE id = ?').bind(intent.id).run();
    expect((await drainOutboxRound(env)).sent).toBeGreaterThanOrEqual(1);
    const msg = sent.find((m) => m.eventId === intent.id);
    expect(msg).toMatchObject({ type: 'account.locked', userId: id, v: 1, standing: { status: 'locked' } });
    expect(await rowsOf(intent.id)).toHaveLength(0);
  });

  it('publishEvent records the event before it reads anything; a refused send keeps the row and a good one removes it', async () => {
    const sent = spyQueues();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = await seedUser({ email: 'wa@example.com' });
    await know(id, 'unicou');
    await know(id, 'unibooks');
    vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockRejectedValueOnce(new Error('down'));
    expect(await publishEvent(env, { type: 'account.locked', userId: id })).toEqual(['unibooks']);
    const rows = (
      await d1
        .prepare('SELECT id, product, attempts FROM event_outbox WHERE payload LIKE ?')
        .bind(`%${id}%`)
        .all<{ id: string; product: string; attempts: number }>()
    ).results;
    expect(rows.map((r) => `${r.product}:${r.attempts}`)).toEqual(['unicou:1']); // unibooks went out and its row went with it
    expect(sent.filter((m) => m.type === 'account.locked')).toHaveLength(1);
    expect((await drainOutboxRound(env)).sent).toBeGreaterThanOrEqual(1);
    expect(await rowsOf(rows[0]?.id ?? '')).toHaveLength(0);
  });

  it('account.deleted reaches the products that knew the person even though user_products is gone by the time it is sent', async () => {
    const sent = spyQueues();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = await seedUser({ email: 'gone@example.com' });
    await know(id, 'unibooks');
    const draft = { type: 'account.deleted', userId: id } as const;
    const intent = eventIntent(env, draft, { recipients: ['unibooks'] });
    await runBatch(createDb(env.UNIAUTH_DB), [...intent.statements]);
    await d1.prepare('DELETE FROM user_products WHERE user_id = ?').bind(id).run();
    await d1.prepare('UPDATE event_outbox SET created_at = created_at - 600000 WHERE id = ?').bind(intent.id).run();
    await drainOutboxRound(env);
    expect(sent.find((m) => m.eventId === intent.id)).toMatchObject({ type: 'account.deleted', userId: id, v: 1 });
  });

  it('past the max age an ordinary event is dropped with an error and a metric; account.deleted and school.pii_cleared are kept', async () => {
    spyQueues();
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockRejectedValue(new Error('down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const old = Date.now() - 8 * DAY;
    await insertRow(
      'old-consent',
      'unibooks',
      { intent: 1, draft: { type: 'consent.changed', document: 'd', version: '1', publishedAt: 1 } },
      old,
    );
    await insertRow('old-deleted', 'unibooks', { intent: 1, draft: { type: 'account.deleted', userId: 'nobody' } }, old);
    await insertRow(
      'old-pii',
      'unibooks',
      { type: 'school.pii_cleared', userId: 'nobody', clearedAt: 1, eventId: 'old-pii', at: 1, v: 1 },
      old,
    );
    await drainOutboxRound(env);
    expect(await rowsOf('old-consent')).toHaveLength(0);
    expect(await rowsOf('old-deleted')).toHaveLength(1);
    expect(await rowsOf('old-pii')).toHaveLength(1);
    const lines = error.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('uniauth.outbox.expired') && l.includes('old-consent') && l.includes('consent.changed'))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes('uniauth.outbox.stuck') && l.includes('old-deleted'))).toBe(true);
    expect(lines.some((l) => l.includes('uniauth.outbox.expired') && l.includes('old-deleted'))).toBe(false);
    await d1.prepare("DELETE FROM event_outbox WHERE id IN ('old-deleted', 'old-pii')").run();
  });

  it('a row another drain holds (locked, or leased) is skipped, not sent twice and not waited for', async () => {
    const sent = spyQueues();
    const t = Date.now() - 60_000;
    await insertRow(
      'held-1',
      'unibooks',
      { intent: 1, draft: { type: 'consent.changed', document: 'd', version: 'held', publishedAt: 1 } },
      t,
    );
    await insertRow(
      'held-2',
      'unibooks',
      { intent: 1, draft: { type: 'consent.changed', document: 'd', version: 'leased', publishedAt: 1 } },
      t,
    );
    await insertRow(
      'held-3',
      'unibooks',
      { intent: 1, draft: { type: 'consent.changed', document: 'd', version: 'free', publishedAt: 1 } },
      t,
    );
    await d1
      .prepare("UPDATE event_outbox SET claimed_until = ? WHERE id = 'held-2'")
      .bind(Date.now() + 60_000)
      .run();
    const other = postgres(env.UNIAUTH_DB.connectionString, { max: 1, fetch_types: false, onnotice: () => {} });
    try {
      await other.begin(async (tx) => {
        await tx`SELECT 1 FROM event_outbox WHERE id = 'held-1' FOR UPDATE`; // "the other drain" holds it mid-claim
        await drainOutboxRound(env);
      });
    } finally {
      await other.end();
    }
    expect(sent.map((m) => (m as { version?: string }).version)).toEqual(['free']);
    expect(await rowsOf('held-1')).toHaveLength(1);
    expect(await rowsOf('held-2')).toHaveLength(1);
    expect(await rowsOf('held-3')).toHaveLength(0);
    await d1.prepare("DELETE FROM event_outbox WHERE id IN ('held-1', 'held-2')").run();
  });

  it('a failed send releases the lease and counts the attempt', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockRejectedValue(new Error('down'));
    await insertRow(
      'fail-1',
      'unibooks',
      { intent: 1, draft: { type: 'consent.changed', document: 'd', version: 'f', publishedAt: 1 } },
      Date.now() - 60_000,
    );
    const r = await drainOutboxRound(env);
    expect(r).toMatchObject({ sent: 0, pending: true });
    const row = await d1
      .prepare("SELECT attempts, claimed_until FROM event_outbox WHERE id = 'fail-1'")
      .first<{ attempts: number; claimed_until: number | null }>();
    expect(row).toEqual({ attempts: 2, claimed_until: null });
    await d1.prepare("DELETE FROM event_outbox WHERE id = 'fail-1'").run();
  });
});
