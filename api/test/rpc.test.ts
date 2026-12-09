import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { UniBooksClient, UniCouClient } from '../src/rpc';

describe('rpc entrypoints', () => {
  it('fix the client identity in the class, not in the call', () => {
    const books = new UniBooksClient({ waitUntil() {}, passThroughOnException() {} } as never, env);
    const cou = new UniCouClient({ waitUntil() {}, passThroughOnException() {} } as never, env);
    expect(books.ping()).toEqual({ ok: true, data: { client: 'unibooks', env: 'test' } });
    expect(cou.ping()).toEqual({ ok: true, data: { client: 'unicou', env: 'test' } });
  });
});
