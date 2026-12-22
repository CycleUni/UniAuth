/**
 * Edge cache (Cache API, per data centre) for the public, viewer-independent GETs: /config, /schools, /sso/schools. Five minutes at
 * most; the writers that change what they show (terms, schools, school sign-in) delete the keys of THEIR data centre, so a person who
 * just published sees it at once and everywhere else it catches up within the five minutes. Only 200 responses are stored; a cache
 * that fails falls back to computing. Pattern: UniCou's lib/edgeCache.ts.
 *
 * `EDGE_CACHE=0` turns it off (the test suite does, so a read after a database write is never stale; test/edge-cache.test.ts turns it on).
 */
import type { Context } from 'hono';
import type { AppEnv, Env } from '../env';

const INTERNAL_CACHE_ORIGIN = 'https://cache.uniauth.internal';
export const PUBLIC_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=3600';

const keyOf = (path: string) => new Request(`${INTERNAL_CACHE_ORIGIN}/v1/${path.replace(/^\/+/, '')}`);
const enabled = (env: Pick<Env, 'EDGE_CACHE'>) => env.EDGE_CACHE !== '0';

export async function edgeCached(
  c: Context<AppEnv>,
  path: string,
  compute: () => Promise<Response> | Response,
  cacheControl = PUBLIC_CACHE_CONTROL,
): Promise<Response> {
  if (!enabled(c.env)) {
    const res = await compute();
    if (res.status === 200) res.headers.set('Cache-Control', cacheControl);
    return res;
  }
  const key = keyOf(path);
  let cache: Cache | undefined;
  try {
    cache = caches.default;
    const hit = await cache.match(key);
    if (hit) {
      const res = new Response(hit.body, hit);
      res.headers.set('X-Edge-Cache', 'hit');
      return res;
    }
  } catch (e) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'edge cache read failed', path, err: String(e) }));
    cache = undefined;
  }
  const fresh = await compute();
  if (fresh.status !== 200) return fresh;
  const res = new Response(fresh.body, fresh);
  res.headers.set('Cache-Control', cacheControl);
  if (cache) {
    const store = cache.put(key, res.clone()).catch((e: unknown) => {
      console.warn(JSON.stringify({ level: 'warn', msg: 'edge cache write failed', path, err: String(e) }));
    });
    try {
      c.executionCtx.waitUntil(store);
    } catch {
      await store; // no execution context (unit tests)
    }
  }
  res.headers.set('X-Edge-Cache', 'miss');
  return res;
}

/** Drop cached copies (this data centre's) after the data they hold changed. Never throws. */
export async function edgePurge(env: Pick<Env, 'EDGE_CACHE'>, paths: readonly string[]): Promise<void> {
  if (!enabled(env)) return;
  try {
    await Promise.all(paths.map((p) => caches.default.delete(keyOf(p))));
  } catch (e) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'edge cache purge failed', err: String(e) }));
  }
}

/** The cache paths of /config, /sso/schools and /schools (every region the table knows, and none). */
export const PURGE_CONFIG = ['config'] as const;
export const PURGE_SSO = ['sso/schools'] as const;
export const PURGE_WEBAUTHN = ['well-known/webauthn'] as const;
export const schoolPaths = (regions: readonly string[]) => ['schools', ...regions.map((r) => `schools?region=${r}`)];
