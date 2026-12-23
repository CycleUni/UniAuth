/** 0010_unicou_mcp_callback.sql on a client that already has addresses, as in production. It already ran on the empty list of the test database. */
import { expect, it } from 'vitest';
import { d1 } from './pg';

// Typed in standing-version.test.ts.
const files = import.meta.glob('../src/db/migrations/0010_*.sql', { query: '?raw', import: 'default', eager: true });
const migration = Object.values(files)[0] ?? expect.fail('0010_*.sql is missing');
const CALLBACK = 'https://unicou.app/mcp/callback';

const read = async (id: string) => {
  const row = await d1.prepare('SELECT redirect_uris FROM clients WHERE id = ?').bind(id).first<{ redirect_uris: string }>();
  return JSON.parse(row?.redirect_uris ?? 'null') as string[];
};

it('registers the address for UniCou only, after the ones that are there, once', async () => {
  expect(await read('unicou')).toContain(CALLBACK);
  expect(await read('unibooks')).not.toContain(CALLBACK);

  const existing = ['https://unicou.app/login', 'https://unicou.app/admin/login/'];
  await d1.prepare("UPDATE clients SET redirect_uris = ? WHERE id = 'unicou'").bind(JSON.stringify(existing)).run();
  await d1.exec(migration);
  expect(await read('unicou')).toEqual([...existing, CALLBACK]);
  await d1.exec(migration);
  expect(await read('unicou')).toEqual([...existing, CALLBACK]);
});
