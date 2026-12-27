import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { login, post, seedUser, stubTurnstile } from './helpers';

const attempt = (email: string, password: string) => post('/auth/login', { email, password, turnstile: 'ok' });

describe('the failure counter is cleared only when there is one', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('a login that never failed makes no KV delete', async () => {
    await seedUser({ email: 'clean@example.com', password: 'right-password' });
    const del = vi.spyOn(env.UNIAUTH_KV, 'delete');
    await login('clean@example.com', 'right-password');
    expect(del).not.toHaveBeenCalled();
  });

  it('after wrong passwords, the next right one deletes the counter and the lockout budget is whole again', async () => {
    await seedUser({ email: 'slip@example.com', password: 'right-password' });
    for (let i = 0; i < 3; i++) expect((await attempt('slip@example.com', 'wrong-password')).status).toBe(401);
    expect(await env.UNIAUTH_KV.get('fail:slip@example.com', 'json')).toEqual({ total: 3, by: { unknown: 3 } });

    const del = vi.spyOn(env.UNIAUTH_KV, 'delete');
    expect((await attempt('slip@example.com', 'right-password')).status).toBe(200);
    expect(del).toHaveBeenCalledWith('fail:slip@example.com');
    expect(await env.UNIAUTH_KV.get('fail:slip@example.com')).toBeNull();
  });

  it('five failures still lock the address, right password or not', async () => {
    await seedUser({ email: 'lock@example.com', password: 'right-password' });
    for (let i = 0; i < 5; i++) await attempt('lock@example.com', 'wrong-password');
    expect((await attempt('lock@example.com', 'right-password')).status).toBe(429);
  });
});
