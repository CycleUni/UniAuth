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

  describe('an address with no file', () => {
    const asked: string[] = [];
    const pages = (page: () => Response) => ({
      ...env,
      ASSETS: {
        fetch: (url: URL) => {
          asked.push(url.pathname);
          return Promise.resolve(page());
        },
      } as unknown as Fetcher,
    });
    const page = () =>
      new Response('<h1>none</h1>', {
        headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'", 'Cache-Control': 'public', ETag: '"x"' },
      });

    it('gets the page with its policy, status 404, never stored', async () => {
      for (const path of ['/account/nope', '/account/admin/nope/deeper', '/accounts']) {
        asked.length = 0;
        const res = await app.request(path, { headers: { 'If-None-Match': '"x"' } }, pages(page));
        expect(res.status).toBe(404);
        expect(await res.text()).toBe('<h1>none</h1>');
        expect(asked).toEqual(['/404']);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('content-security-policy')).toBe("default-src 'self'");
        expect(res.headers.get('etag')).toBeNull();
      }
    });

    it('a missing bundle is a bare 404, never stored', async () => {
      asked.length = 0;
      const res = await app.request('/account/_astro/login.c1zzoWc9.js', {}, pages(page));
      expect([res.status, res.headers.get('cache-control'), asked]).toEqual([404, 'no-store', []]);
    });

    it('still answers 404 when the page itself is not there, and JSON under the API', async () => {
      const none = pages(() => new Response(null, { status: 404 }));
      const res = await app.request('/account/nope', {}, none);
      expect([res.status, res.headers.get('cache-control')]).toEqual([404, 'no-store']);
      const api = await app.request('/account/api/nope.js', {}, none);
      expect([api.status, await api.json()]).toEqual([404, { error: { code: 'common.errNotFound' } }]);
    });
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
