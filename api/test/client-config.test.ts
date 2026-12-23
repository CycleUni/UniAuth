import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientAppSchemes, clientOrigins } from '../src/lib/client-config';
import { production } from './helpers';

const files = import.meta.glob('../wrangler.jsonc', { query: '?raw', import: 'default', eager: true });
const wrangler = Object.values(files)[0] as string;
const HASH = `android:apk-key-hash:${'aB3_-'.repeat(8)}xyz`;
const origins = (list: string, e: typeof env = env, id = 'unibooks') => clientOrigins({ ...e, CLIENT_ORIGINS: list }, id);

describe('CLIENT_ORIGINS and CLIENT_APP_SCHEMES', () => {
  afterEach(() => vi.restoreAllMocks());

  it('gives each client its own entries, and none when unset or unknown', () => {
    const list = `unicou=https://unicou.app, ${HASH}; unibooks=https://unibooks.app`;
    expect(origins(list)).toEqual(['https://unibooks.app']);
    expect(origins(list, env, 'unicou')).toEqual(['https://unicou.app', HASH]);
    expect(origins(list, env, 'uni')).toEqual([]);
    expect(origins('')).toEqual([]);
    expect(clientOrigins({ ...env, CLIENT_ORIGINS: undefined }, 'unibooks')).toEqual([]);
    expect(clientAppSchemes({ ...env, CLIENT_APP_SCHEMES: 'unicou=com.CycleUni.app' }, 'unicou')).toEqual(['com.cycleuni.app:']);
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

  it('every entry committed in wrangler.jsonc is valid in production', () => {
    const list = /"CLIENT_ORIGINS": "([^"]*)"/.exec(wrangler)?.[1] ?? '';
    const parts = list.split(';').map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1).split(',')] as const);
    expect(parts.map(([id]) => id)).toContain('unicou');
    for (const [id, entries] of parts) {
      expect(['unibooks', 'unicou']).toContain(id);
      expect(origins(list, production(), id)).toEqual(entries);
    }
    expect(origins(list, production(), 'unicou')).toContain('https://unicou.app');
  });
});
