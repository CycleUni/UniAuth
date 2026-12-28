// Cost and abuse controls on the public sign-in family: mail caps, the daily breaker, notice de-duplication, failed-login rows,
// the body limit and the order of the cheap checks before the Turnstile call.
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { cleanup } from '../src/services/invites';
import { canonicalMailbox } from '../src/services/limits';
import { API, captureMail, post, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const from = (ip: string) => ({ 'CF-Connecting-IP': ip });
const register = (email: string, ip?: string) =>
  post('/auth/register', { email, password: 'long-enough-pw', display_name: 'N', turnstile: 'ok' }, undefined, ip ? from(ip) : {});
const forgot = (email: string, ip?: string) => post('/auth/password/forgot', { email, turnstile: 'ok' }, undefined, ip ? from(ip) : {});
const failedRows = async () =>
  (await d1.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'auth.login_failed'").first<{ n: number }>())?.n ?? 0;

describe('canonicalMailbox (the key the per-address mail cap counts under)', () => {
  it('drops +tags everywhere and dots only for Gmail; googlemail.com is gmail.com', () => {
    expect(canonicalMailbox('a.b+x@gmail.com')).toBe('ab@gmail.com');
    expect(canonicalMailbox('ab+y+z@googlemail.com')).toBe('ab@gmail.com');
    expect(canonicalMailbox('first.last+tag@school.edu.tw')).toBe('first.last@school.edu.tw');
    expect(canonicalMailbox('+only@example.com')).toBe('+only@example.com');
    expect(canonicalMailbox('plain')).toBe('plain');
  });
});

describe('mail abuse limits', () => {
  let mail: ReturnType<typeof captureMail>;
  beforeEach(() => {
    stubTurnstile();
    mail = captureMail();
  });
  afterEach(() => vi.restoreAllMocks());

  it('+tag and Gmail dots do not give a new per-address allowance (6 per hour in all)', async () => {
    const variants = [
      't.arget@gmail.com',
      'target+1@gmail.com',
      'ta.rget+2@gmail.com',
      'targ.et+3@googlemail.com',
      'target+4@gmail.com',
      't.a.r.g.e.t@gmail.com',
    ];
    for (const v of variants) expect((await forgot(v)).status).toBe(202);
    expect((await forgot('target+7@gmail.com')).status).toBe(429);
    expect((await forgot('someone.else@gmail.com')).status).toBe(202);
  });

  // Small caps of its own: the deployed ones (wrangler.jsonc) are sized for a school and would mean hundreds of requests here.
  const cappedAt = (perHour: number, perDay: number) => {
    const capped = { ...env, MAIL_IP_PER_HOUR: String(perHour), MAIL_IP_PER_DAY: String(perDay) };
    const ask = async (path: string, body: unknown, ip: string) => {
      const headers = { 'Content-Type': 'application/json', ...from(ip) };
      return (await app.request(`${API}${path}`, { method: 'POST', body: JSON.stringify(body), headers }, capped)).status;
    };
    return {
      forgot: (email: string, ip: string) => ask('/auth/password/forgot', { email, turnstile: 'ok' }, ip),
      register: (email: string, ip: string) =>
        ask('/auth/register', { email, password: 'long-enough-pw', display_name: 'N', turnstile: 'ok' }, ip),
    };
  };

  it('one client address (and its /64) is capped on mails per hour, whatever addresses it asks for', async () => {
    const perHour = 5;
    const c = cappedAt(perHour, 50);
    for (let i = 0; i < perHour; i++) expect(await c.forgot(`cap-a${i}@example.com`, '203.0.113.50')).toBe(202);
    expect(await c.forgot('cap-a-next@example.com', '203.0.113.50')).toBe(429);
    expect(await c.register('cap-a-reg@example.com', '203.0.113.50')).toBe(429); // register and forgot share the budget
    expect(await c.forgot('cap-b@example.com', '203.0.113.51')).toBe(202); // another address is unaffected

    for (let i = 0; i < perHour; i++) expect(await c.forgot(`v6-${i}@example.com`, `2001:db8:9:9::${i + 1}`)).toBe(202);
    expect(await c.forgot('v6-next@example.com', '2001:db8:9:9:ffff::1')).toBe(429); // same /64
  });

  it('the daily cap stops one client address before the hourly one when it is lower', async () => {
    const c = cappedAt(50, 3);
    for (let i = 0; i < 3; i++) expect(await c.forgot(`day-${i}@example.com`, '203.0.113.60')).toBe(202);
    expect(await c.forgot('day-next@example.com', '203.0.113.60')).toBe(429);
  });

  it('the deployed caps let several classes behind one school address sign up in the same hour', () => {
    expect(Number(env.MAIL_IP_PER_HOUR)).toBeGreaterThanOrEqual(200);
    expect(Number(env.MAIL_IP_PER_DAY)).toBeGreaterThanOrEqual(Number(env.MAIL_IP_PER_HOUR));
  });

  it('the daily breaker pauses sign-up and forgot-password together, and releases when the count drops', async () => {
    await d1.prepare('INSERT INTO mail_sent (message_id, sent_at) VALUES (?, ?), (?, ?)').bind('b-1', Date.now(), 'b-2', Date.now()).run();
    await env.UNIAUTH_KV.delete('mailbreaker:24h'); // the count is cached for a minute
    const capped = { ...env, MAIL_DAILY_CAP: '2' };
    const ask = (path: string, body: unknown) =>
      app.request(`${API}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, capped);
    const reg = { email: 'brk1@example.com', password: 'long-enough-pw', display_name: 'N', turnstile: 'ok' };
    expect((await ask('/auth/register', reg)).status).toBe(503);
    expect((await ask('/auth/password/forgot', { email: 'brk2@example.com', turnstile: 'ok' })).status).toBe(503);
    expect(mail).toHaveLength(0);

    await d1.prepare("DELETE FROM mail_sent WHERE message_id LIKE 'b-%'").run();
    await env.UNIAUTH_KV.delete('mailbreaker:24h'); // the count is cached for a minute
    expect((await ask('/auth/register', { ...reg, email: 'brk3@example.com' })).status).toBe(202);
  });

  it('answers "you already have an account" once per recipient per 24 hours', async () => {
    await seedUser({ email: 'owner@example.com', password: 'right-password' });
    for (let i = 0; i < 3; i++) expect((await register('owner@example.com')).status).toBe(202);
    expect(mail.filter((m) => m.type === 'account_exists')).toHaveLength(1);
    await register('Owner+again@example.com'); // another spelling of the same mailbox is the same recipient only for the notice cap
  });
});

describe('failed sign-ins', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());
  const attempt = (email: string, ip: string) =>
    post('/auth/login', { email, password: 'wrong-password', turnstile: 'ok' }, undefined, from(ip));

  it('a failure against a real account is always recorded; against unknown addresses only within a small per-address budget', async () => {
    await seedUser({ email: 'real@example.com', password: 'right-password' });
    const before = await failedRows();
    for (let i = 0; i < 4; i++) await attempt('real@example.com', '198.51.100.1');
    expect(await failedRows()).toBe(before + 4);

    for (let i = 0; i < 25; i++) await attempt(`ghost${i}@example.com`, '198.51.100.2');
    expect((await failedRows()) - (before + 4)).toBe(10); // the 10-per-minute counter
  });
});

describe('the front door', () => {
  afterEach(() => vi.restoreAllMocks());
  it('refuses a body over 16 KB on /auth/* before reading it', async () => {
    const big = JSON.stringify({ email: 'a@example.com', password: 'x'.repeat(40_000) });
    const res = await app.request(
      `${API}/auth/login`,
      { method: 'POST', body: big, headers: { 'Content-Type': 'application/json', 'Content-Length': String(big.length) } },
      env,
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'common.errValidation' } });
  });

  it('counts the address before the Turnstile call: a flood never reaches the external check', async () => {
    const siteverify = vi.spyOn(globalThis, 'fetch');
    const refused = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const res = await app.request(
      `${API}/auth/login`,
      {
        method: 'POST',
        body: JSON.stringify({ email: 'a@example.com', password: 'x', turnstile: 't' }),
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.9' },
      },
      { ...env, UNIAUTH_PRECHALLENGE_IP_LIMIT: refused },
    );
    expect(res.status).toBe(429);
    expect(siteverify).not.toHaveBeenCalled();
  });
});

describe('housekeeping of failed sign-ins', () => {
  it('drops failed-login rows after 30 days and keeps every other audit row (365 days)', async () => {
    const old = Date.now() - 40 * 86_400_000;
    await d1
      .prepare(
        "INSERT INTO audit_events (id, at, actor_kind, action) VALUES ('f-old', ?, 'user', 'auth.login_failed'), ('f-new', ?, 'user', 'auth.login_failed'), ('l-old', ?, 'user', 'auth.login')",
      )
      .bind(old, Date.now(), old)
      .run();
    await cleanup(env);
    const ids = (
      await d1.prepare("SELECT id FROM audit_events WHERE id IN ('f-old','f-new','l-old') ORDER BY id").all<{ id: string }>()
    ).results.map((r) => r.id);
    expect(ids).toEqual(['f-new', 'l-old']);
  });
});
