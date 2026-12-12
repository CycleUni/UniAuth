import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app';

describe('app', () => {
  it('serves /health under the /account/api prefix, uncached', async () => {
    const res = await app.request('/account/api/health', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('404s outside the prefix with the error envelope', async () => {
    const res = await app.request('/health', {}, env);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'common.errNotFound' } });
  });

  it('GET /config exposes public settings only', async () => {
    const res = await app.request('/account/api/config', {}, env);
    const body = await res.json<Record<string, unknown>>();
    expect(body.turnstile_site_key).toBeTypeOf('string');
    expect(body.about).toEqual({
      cycleuni: 'https://cycleuni.com/about/',
      unibooks: 'https://unibooks.app/about/',
      unicou: 'https://unicou.app/about/',
    });
    expect(JSON.stringify(body)).not.toContain('SECRET');
  });
});
