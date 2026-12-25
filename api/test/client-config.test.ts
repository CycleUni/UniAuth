import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientActive, clientAudiences, clientOrigins, clientRedirectUris } from '../src/lib/client-config';
import { production } from './helpers';

const files = import.meta.glob('../wrangler.jsonc', { query: '?raw', import: 'default', eager: true });
const wrangler = Object.values(files)[0] as string;
const HASH = `android:apk-key-hash:${'aB3_-'.repeat(8)}xyz`;
const origins = (list: string, e: typeof env = env, id = 'unibooks') => clientOrigins({ ...e, CLIENT_ORIGINS: list }, id);

describe('CLIENT_ORIGINS', () => {
  afterEach(() => vi.restoreAllMocks());

  it('gives each client its own entries, and none when unset or unknown', () => {
    const list = `unicou=https://unicou.app, ${HASH}; unibooks=https://unibooks.app`;
    expect(origins(list)).toEqual(['https://unibooks.app']);
    expect(origins(list, env, 'unicou')).toEqual(['https://unicou.app', HASH]);
    expect(origins(list, env, 'uni')).toEqual([]);
    expect(origins('')).toEqual([]);
    expect(clientOrigins({ ...env, CLIENT_ORIGINS: undefined }, 'unibooks')).toEqual([]);
  });

  it('ignores what is not exactly an https origin or an Android key hash, with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = [
      'https://unibooks.app/',
      'https://unibooks.app/path',
      'https://*.unibooks.app',
      'http://unibooks.app',
      'https://u@unibooks.app',
      'unibooks.app',
      'android:apk-key-hash:short',
      `android:apk-key-hash:${'A'.repeat(42)}=`,
      `android:com.cycleuni.unicou:${'A'.repeat(43)}`,
    ];
    expect(origins(`unibooks=${bad.join(',')}`)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(bad.length);
  });

  it('takes http localhost in development, never in production', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(origins('unibooks=http://localhost:5173')).toEqual(['http://localhost:5173']);
    expect(origins('unibooks=http://localhost:5173', production())).toEqual([]);
  });
});

describe('CLIENT_REDIRECT_URIS', () => {
  afterEach(() => vi.restoreAllMocks());
  const uris = (list: string[], e: typeof env = env) =>
    clientRedirectUris({ ...e, CLIENT_REDIRECT_URIS: `unicou=https://unicou.app/x;unibooks=${list.join(',')}` }, 'unibooks');

  it("takes https addresses and an app's own scheme, as they are written", () => {
    const good = ['https://unibooks.app/auth/callback', 'https://unibooks.app/cb?a=1&b=2', 'com.cycleuni.app:/sso'];
    expect(uris(good, production())).toEqual(good);
  });

  it('refuses http, wildcards, credentials, fragments and schemes a browser runs', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = [
      'http://unibooks.app/cb',
      'https://*.unibooks.app/cb',
      'https://user:pw@unibooks.app/cb',
      'https://unibooks.app/cb#x',
      'https://unibooks.app\\@evil.test/cb',
      'javascript:alert(1)',
      'ftp://unibooks.app/cb',
      'not a url',
    ];
    expect(uris(bad)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(bad.length);
  });

  it('takes http on this machine in development, never in production', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const local = ['http://localhost:5173/cb', 'http://[::1]:8787/cb'];
    expect(uris(local)).toEqual(local);
    expect(uris(local, production())).toEqual([]);
  });
});

describe('audiences and CLIENTS_OFF', () => {
  afterEach(() => vi.restoreAllMocks());

  it("audiences have their provider's shape and belong to one product", () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const e = {
      ...env,
      CLIENT_GOOGLE_AUDIENCES: 'unibooks=gid,123-abc.apps.googleusercontent.com;unicou=456.apps.googleusercontent.com',
      CLIENT_APPLE_AUDIENCES: 'unibooks=*,com.cycleuni.unibooks',
    };
    expect(clientAudiences(e, 'unibooks')).toEqual({ google: ['123-abc.apps.googleusercontent.com'], apple: ['com.cycleuni.unibooks'] });
    expect(clientAudiences(e, 'unicou')).toEqual({ google: ['456.apps.googleusercontent.com'], apple: [] });
  });

  it('a product is on unless it is listed', () => {
    const on = (list: string | undefined) => ['unibooks', 'unicou'].filter((id) => clientActive({ ...env, CLIENTS_OFF: list }, id));
    expect(on(undefined)).toEqual(['unibooks', 'unicou']);
    expect(on('')).toEqual(['unibooks', 'unicou']);
    expect(on('unicou')).toEqual(['unibooks']);
    expect(on(' unicou , unibooks ')).toEqual([]);
  });
});

describe('the values committed in wrangler.jsonc', () => {
  const value = (name: string) => new RegExp(`"${name}": "([^"]*)"`).exec(wrangler)?.[1] ?? '';
  const prod = {
    ...production(),
    CLIENT_ORIGINS: value('CLIENT_ORIGINS'),
    CLIENT_REDIRECT_URIS: value('CLIENT_REDIRECT_URIS'),
    CLIENT_GOOGLE_AUDIENCES: value('CLIENT_GOOGLE_AUDIENCES'),
    CLIENT_APPLE_AUDIENCES: value('CLIENT_APPLE_AUDIENCES'),
  } as typeof env;

  it.each([
    ['CLIENT_ORIGINS', (id: string) => clientOrigins(prod, id)],
    ['CLIENT_REDIRECT_URIS', (id: string) => clientRedirectUris(prod, id)],
    ['CLIENT_GOOGLE_AUDIENCES', (id: string) => clientAudiences(prod, id).google],
    ['CLIENT_APPLE_AUDIENCES', (id: string) => clientAudiences(prod, id).apple],
  ])('%s: every entry counts in production, and belongs to a product', (name, read) => {
    for (const part of value(name).split(';').filter(Boolean)) {
      const id = part.slice(0, part.indexOf('='));
      expect(['unibooks', 'unicou']).toContain(id);
      expect(read(id)).toEqual(part.slice(part.indexOf('=') + 1).split(','));
    }
  });

  it('UniCou can be signed in to', () => {
    expect(clientOrigins(prod, 'unicou')).toContain('https://unicou.app');
    // The address all of UniCou shares, the one its phone and desktop apps come back to, and the ones of versions before it: the app, its admin console and its MCP server.
    for (const path of ['/auth/callback', '/api/v1/auth/sso/callback', '/login', '/admin/login/', '/mcp/callback'])
      expect(clientRedirectUris(prod, 'unicou')).toContain(`https://unicou.app${path}`);
    // Google only on CycleUni's own page: no Google app of UniCou's counts.
    expect(clientAudiences(prod, 'unicou').google).toEqual([]);
    expect(clientAudiences(prod, 'unicou').apple).not.toEqual([]);
  });
});
