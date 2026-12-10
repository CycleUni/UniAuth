import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { API, login, seedUser, stubTurnstile } from './helpers';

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
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
    const cookie = await login('limit-admin@example.com', 'right-password');
    const ok = counter(true);
    expect((await get('/admin/users?q=limit', cookie, { UNIAUTH_LIMIT_60_PER_MIN: ok })).status).toBe(200);
    expect(ok.limit).toHaveBeenCalledWith({ key: `admin:${id}` });
    expect((await get('/admin/users?q=limit', cookie, { UNIAUTH_LIMIT_60_PER_MIN: counter(false) })).status).toBe(429);
  });
});
