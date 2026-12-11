import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { publishEvent, type AuthEventMessage } from '../src/services/events';
import { cleanup } from '../src/services/invites';
import { importSchools } from '../src/services/schools';
import { API, books, cou, seedUser } from './helpers';

function spyQueues() {
  const sent: Record<'books' | 'cou', AuthEventMessage[]> = { books: [], cou: [] };
  vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockImplementation((m) => {
    sent.books.push(m);
    return Promise.resolve({ metadata: {} } as never);
  });
  vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockImplementation((m) => {
    sent.cou.push(m);
    return Promise.resolve({ metadata: {} } as never);
  });
  return sent;
}

describe('product events', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends account events only to the products that know the user, with a fresh eventId each', async () => {
    const sent = spyQueues();
    const id = await seedUser({ email: 'ev@example.com' });
    await env.UNIAUTH_DB.prepare("INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, 'unicou', 1, 1)")
      .bind(id)
      .run();
    expect(await publishEvent(env, { type: 'account.locked', userId: id })).toEqual(['unicou']);
    expect(sent.books).toHaveLength(0);
    expect(sent.cou[0]).toMatchObject({ type: 'account.locked', userId: id });
    await publishEvent(env, { type: 'account.locked', userId: id });
    expect(sent.cou[1]?.eventId).not.toBe(sent.cou[0]?.eventId);
  });

  it('sends platform events to every product, and a dead queue does not fail the caller', async () => {
    const sent = spyQueues();
    vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockRejectedValue(new Error('down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await publishEvent(env, { type: 'consent.changed', document: 'cycleuni', version: '2', publishedAt: 1 })).toEqual(['unibooks']);
    expect(sent.books).toHaveLength(1);
  });

  it('announces a school change when an import is applied, but not for a preview', async () => {
    const sent = spyQueues();
    const item = { name: 'Event U', email_domain: 'event-u.edu.tw', region: 'TW', code: 'EVU' };
    await importSchools(env, [item], false);
    expect(sent.books).toHaveLength(0);
    await importSchools(env, [item], true);
    expect(sent.books[0]).toMatchObject({ type: 'school.changed' });
    expect(sent.cou).toHaveLength(1);
  });
});

describe('roster invites', () => {
  it('creates a pending account, extends it on a second invite, and leaves a real account alone', async () => {
    const first = await cou().createInvite({ email: 'Roster@Example.com', displayName: 'Rosa' });
    expect(first).toMatchObject({ ok: true, data: { created: true, activated: false } });
    const id = first.ok ? first.data.userId : '';
    await env.UNIAUTH_DB.prepare('UPDATE users SET invite_expires_at = 5 WHERE id = ?').bind(id).run();
    expect(await cou().createInvite({ email: 'roster@example.com' })).toMatchObject({
      data: { userId: id, created: false, activated: false },
    });
    const row = await env.UNIAUTH_DB.prepare('SELECT invite_expires_at FROM users WHERE id = ?')
      .bind(id)
      .first<{ invite_expires_at: number }>();
    expect(row?.invite_expires_at).toBeGreaterThan(Date.now());

    const real = await seedUser({ email: 'real@example.com', password: 'right-password' });
    expect(await books().createInvite({ email: 'real@example.com' })).toMatchObject({
      data: { userId: real, created: false, activated: true },
    });
  });

  it('cannot be signed into with a password, and is removed by the cleanup once expired', async () => {
    const res = await cou().createInvite({ email: 'ghost@example.com' });
    const id = res.ok ? res.data.userId : '';
    const login = await app.request(
      `${API}/auth/login`,
      {
        method: 'POST',
        body: JSON.stringify({ email: 'ghost@example.com', password: 'anything-123', turnstile: 'x' }),
        headers: { 'Content-Type': 'application/json' },
      },
      env,
    );
    expect(login.status).not.toBe(200);
    await env.UNIAUTH_DB.prepare('UPDATE users SET invite_expires_at = 5 WHERE id = ?').bind(id).run();
    expect((await cleanup(env)).invites).toBeGreaterThanOrEqual(1);
    expect(await env.UNIAUTH_DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(id).first()).toBeNull();
  });
});

describe('event outbox', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps an event a queue refused and sends it again, with the same eventId, once the queue works', async () => {
    const { drainOutbox } = await import('../src/services/events');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const down = vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockRejectedValue(new Error('down'));
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockResolvedValue({ metadata: {} } as never);
    await publishEvent(env, { type: 'consent.changed', document: 'cycleuni', version: 'outbox-1', publishedAt: 1 });
    const queued = await env.UNIAUTH_DB.prepare("SELECT id, product, payload FROM event_outbox WHERE payload LIKE '%outbox-1%'").all<{
      id: string;
      product: string;
      payload: string;
    }>();
    expect(queued.results).toHaveLength(1);
    expect(queued.results[0]?.product).toBe('unicou');
    expect(await drainOutbox(env)).toBe(0); // still down: it stays
    down.mockResolvedValue({ metadata: {} } as never);
    expect(await drainOutbox(env)).toBeGreaterThanOrEqual(1); // plus anything an earlier test left behind
    expect(down).toHaveBeenLastCalledWith(expect.objectContaining({ eventId: queued.results[0]?.id, version: 'outbox-1', publishedAt: 1 }));
    expect(await env.UNIAUTH_DB.prepare("SELECT 1 FROM event_outbox WHERE payload LIKE '%outbox-1%'").first()).toBeNull();
  });

  it('gives up on events older than a week', async () => {
    const { drainOutbox } = await import('../src/services/events');
    await env.UNIAUTH_DB.prepare("INSERT INTO event_outbox (id, product, payload, created_at) VALUES ('old-ev', 'unicou', '{}', ?)")
      .bind(Date.now() - 8 * 86_400_000)
      .run();
    await drainOutbox(env);
    expect(await env.UNIAUTH_DB.prepare("SELECT 1 FROM event_outbox WHERE id = 'old-ev'").first()).toBeNull();
  });
});
