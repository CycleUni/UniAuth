import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { API, login, seedUser, stubTurnstile } from './helpers';

const send = (path: string, init: RequestInit) => app.request(`${API}${path}`, init, env);

describe('CSRF guard on cookie-authenticated writes', () => {
  beforeEach(() => {
    stubTurnstile();
  });
  afterEach(() => vi.restoreAllMocks());

  it('needs application/json, and a browser must say where it comes from', async () => {
    await seedUser({ email: 'csrf@example.com', password: 'right-password' });
    const cookie = await login('csrf@example.com', 'right-password');
    const base = { method: 'PATCH', body: JSON.stringify({ displayName: 'X' }) };
    const json = { 'Content-Type': 'application/json', Cookie: cookie };

    // a form post or text/plain fetch (no preflight) never carries the session
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await send('/me', { ...base, headers: { ...json, 'Content-Type': type, Origin: env.SITE_ORIGIN } });
      expect(res.status).toBe(415);
    }
    // a browser with neither Origin nor Sec-Fetch-Site
    const browser = { ...json, 'User-Agent': 'Mozilla/5.0 (X11)' };
    expect((await send('/me', { ...base, headers: browser })).status).toBe(403);
    // the same browser, identified by either header, is let through; so is a non-browser client
    expect((await send('/me', { ...base, headers: { ...browser, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(200);
    expect((await send('/me', { ...base, headers: { ...browser, Origin: env.SITE_ORIGIN } })).status).toBe(200);
    expect((await send('/me', { ...base, headers: json })).status).toBe(200);
    // another origin is still refused
    expect((await send('/me', { ...base, headers: { ...json, Origin: 'https://evil.example' } })).status).toBe(403);
  });

  it('lets a bodyless write through: sign-out carries no Content-Type and must still clear the session', async () => {
    await seedUser({ email: 'signout@example.com', password: 'right-password' });
    const cookie = await login('signout@example.com', 'right-password');
    // What the account page sends: POST, cookie, Origin, Content-Length: 0, no Content-Type.
    const res = await send('/auth/logout', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: env.SITE_ORIGIN, 'Content-Length': '0', 'User-Agent': 'Mozilla/5.0 (Linux; Android)' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('Set-Cookie')).toContain('__Secure-ua_sid=;');
    expect(res.headers.get('Set-Cookie')).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
    // The session is gone server-side too, so the sign-in page will not bounce back to the account page.
    expect((await send('/me', { headers: { Cookie: cookie } })).status).toBe(401);
  });
});

describe('edge cache of the public GETs', () => {
  it('serves /config, /schools and /sso/schools from the cache when it is on', async () => {
    const on = { ...env, EDGE_CACHE: '1' };
    for (const path of ['/config', '/schools', '/sso/schools']) {
      const first = await app.request(`${API}${path}`, {}, on);
      expect(first.status).toBe(200);
      expect(first.headers.get('X-Edge-Cache')).toBe('miss');
      expect(first.headers.get('Cache-Control')).toContain('max-age=300');
      const again = await app.request(`${API}${path}`, {}, on);
      expect(again.headers.get('X-Edge-Cache')).toBe('hit');
      expect(await again.json()).toEqual(await first.json());
    }
  });

  it('is off in the test suite by default', async () => {
    const res = await app.request(`${API}/config`, {}, env);
    expect(res.headers.get('X-Edge-Cache')).toBeNull();
  });
});

describe('audit IP hash', () => {
  it('is the same for a week and changes with the next', async () => {
    const { ipHash } = await import('../src/services/audit');
    const week = 7 * 86_400_000;
    const start = Math.ceil(Date.now() / week) * week; // a week boundary
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      const at = async (t: number) => {
        vi.setSystemTime(t);
        return ipHash(env, '203.0.113.9');
      };
      const first = await at(start);
      expect(await at(start + 3 * 86_400_000)).toBe(first);
      expect(await at(start + week - 1)).toBe(first);
      expect(await at(start + week)).not.toBe(first);
      expect(await ipHash(env, undefined)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
