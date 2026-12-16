import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { ipKey } from '../src/services/limits';
import { API, login, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const counter = (success: boolean) => ({ limit: vi.fn().mockResolvedValue({ success }) });
const get = (path: string, cookie: string, over: Record<string, unknown>) =>
  app.request(`${API}${path}`, { headers: { Cookie: cookie } }, { ...env, ...over });

describe('per-user and per-admin limits', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('/me: reads use the 60/min counter, changes the 30/min one, both keyed by user; a refusal is 429', async () => {
    const id = await seedUser({ email: 'limit1@example.com', password: 'right-password' });
    const cookie = await login('limit1@example.com', 'right-password');
    const read = counter(true);
    const write = counter(true);
    expect((await get('/me', cookie, { UNIAUTH_LIMIT_60_PER_MIN: read, UNIAUTH_LIMIT_30_PER_MIN: write })).status).toBe(200);
    expect(read.limit).toHaveBeenCalledWith({ key: `r:${id}` });
    expect(write.limit).not.toHaveBeenCalled();

    const patch = await app.request(
      `${API}/me`,
      { method: 'PATCH', body: JSON.stringify({ displayName: 'X' }), headers: { 'Content-Type': 'application/json', Cookie: cookie } },
      { ...env, UNIAUTH_LIMIT_60_PER_MIN: read, UNIAUTH_LIMIT_30_PER_MIN: counter(false) },
    );
    expect(patch.status).toBe(429);
    expect((await get('/me', cookie, { UNIAUTH_LIMIT_60_PER_MIN: counter(false) })).status).toBe(429);
  });

  it('/admin: 60/min per administrator', async () => {
    const id = await seedUser({ email: 'limit-admin@example.com', password: 'right-password' });
    await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
    const cookie = await login('limit-admin@example.com', 'right-password');
    const ok = counter(true);
    expect((await get('/admin/users?q=limit', cookie, { UNIAUTH_LIMIT_60_PER_MIN: ok })).status).toBe(200);
    expect(ok.limit).toHaveBeenCalledWith({ key: `admin:${id}` });
    expect((await get('/admin/users?q=limit', cookie, { UNIAUTH_LIMIT_60_PER_MIN: counter(false) })).status).toBe(429);
  });
});

describe('IP limiter keys', () => {
  it('IPv4 is used as it is; IPv6 collapses to its /64, whatever the notation', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:DB8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:0db8:0001:0002:0000:0000:0000:0001')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipKey('::1')).toBe('0:0:0:0::/64');
    expect(ipKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    // Two hosts of one /64 share a key; the next /64 does not.
    expect(ipKey('2001:db8:1:2::1')).toBe(ipKey('2001:db8:1:2:ffff:ffff:ffff:ffff'));
    expect(ipKey('2001:db8:1:3::1')).not.toBe(ipKey('2001:db8:1:2::1'));
  });

  it('an IPv4-mapped IPv6 address is the IPv4 address; garbage is left alone', () => {
    expect(ipKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('64:ff9b::203.0.113.7')).toBe('64:ff9b:0:0::/64');
    expect(ipKey('not:an:ip')).toBe('not:an:ip');
    expect(ipKey('1:2:3:4:5:6:7:8:9')).toBe('1:2:3:4:5:6:7:8:9');
    expect(ipKey('1::2::3')).toBe('1::2::3');
  });
});

describe('limits on unauthenticated and lightly protected endpoints', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  const ip = (v: string) => ({ 'CF-Connecting-IP': v });
  const send = (method: string, path: string, over: Record<string, unknown>, headers: Record<string, string> = {}, body?: unknown) =>
    app.request(
      `${API}${path}`,
      {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      { ...env, ...over },
    );

  it('sign-in family limiter keys an IPv6 client by its /64', async () => {
    const login = counter(true);
    const r = await send('POST', '/auth/passkey/options', { UNIAUTH_LOGIN_IP_LIMIT: login }, ip('2001:db8:1:2:aaaa::9'));
    expect(r.status).toBe(200);
    expect(login.limit).toHaveBeenCalledWith({ key: '2001:db8:1:2::/64' });
  });

  it('token endpoints use the write counter per address; a refusal is 429, no address means no limit', async () => {
    for (const [path, body] of [
      ['/auth/email/verify', { id: 'x', token: 'y' }],
      ['/auth/password/reset', { id: 'x', token: 'y', password: 'a-long-enough-password-1' }],
      ['/auth/email/change', { id: 'x', token: 'y' }],
    ] as const) {
      const ok = counter(true);
      const read = counter(true);
      const res = await send('POST', path, { UNIAUTH_API_WRITE_LIMIT: ok, UNIAUTH_API_READ_LIMIT: read }, ip('203.0.113.9'), body);
      expect(res.status).not.toBe(429);
      expect(ok.limit).toHaveBeenCalledWith({ key: 'w:203.0.113.9' });
      expect(read.limit).not.toHaveBeenCalled();
      expect((await send('POST', path, { UNIAUTH_API_WRITE_LIMIT: counter(false) }, ip('2001:db8:5:6::1'), body)).status).toBe(429);
      const none = counter(false);
      expect((await send('POST', path, { UNIAUTH_API_WRITE_LIMIT: none }, {}, body)).status).not.toBe(429);
      expect(none.limit).not.toHaveBeenCalled();
    }
  });

  it('GET /config, /schools and /sso/schools use the read counter per address', async () => {
    for (const path of ['/config', '/schools', '/sso/schools']) {
      const ok = counter(true);
      const write = counter(true);
      const res = await send('GET', path, { UNIAUTH_API_READ_LIMIT: ok, UNIAUTH_API_WRITE_LIMIT: write }, ip('2001:db8:7:8:1:2:3:4'));
      expect(res.status).toBe(200);
      expect(ok.limit).toHaveBeenCalledWith({ key: 'r:2001:db8:7:8::/64' });
      expect(write.limit).not.toHaveBeenCalled();
      expect((await send('GET', path, { UNIAUTH_API_READ_LIMIT: counter(false) }, ip('203.0.113.9'))).status).toBe(429);
    }
  });

  it('POST /authorize and /consents are limited per signed-in user (30 changes a minute), after the session check', async () => {
    const id = await seedUser({ email: 'limit2@example.com', password: 'right-password' });
    const cookie = await login('limit2@example.com', 'right-password');
    for (const [path, body] of [
      ['/authorize', {}],
      ['/consents', { document: 'terms', version: '1' }],
    ] as const) {
      const ok = counter(true);
      const res = await send('POST', path, { UNIAUTH_LIMIT_30_PER_MIN: ok }, { Cookie: cookie }, body);
      expect(res.status).not.toBe(429);
      expect(ok.limit).toHaveBeenCalledWith({ key: `w:${id}` });
      expect((await send('POST', path, { UNIAUTH_LIMIT_30_PER_MIN: counter(false) }, { Cookie: cookie }, body)).status).toBe(429);
      // Not signed in: 401, the counter is never reached.
      const anon = counter(false);
      expect((await send('POST', path, { UNIAUTH_LIMIT_30_PER_MIN: anon }, {}, body)).status).toBe(401);
      expect(anon.limit).not.toHaveBeenCalled();
    }
  });
});
