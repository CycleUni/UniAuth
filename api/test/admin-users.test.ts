/** GET /admin/users: the whole list for a platform administrator, a search only for the other holders of users.read. */
import { env } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db';
import { call, login, putRole, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
const BULK = 120;
interface Page {
  users: { id: string; email: string; isActive: boolean; deleted: boolean; createdAt: number }[];
  total?: number;
  nextCursor?: string | null;
}

let admin: string;
let support: string;
let auditor: string;
let all: string[]; // every id, in the order the list must have

const get = (query: string, cookie: string) => call('GET', `/admin/users${query}`, undefined, cookie);
const page = async (query: string, cookie = admin) => {
  const res = await get(query, cookie);
  expect(res.status).toBe(200);
  return await res.json<Page>();
};
/** Follow the cursors to the end. */
async function walk(query: string): Promise<Page['users']> {
  const out: Page['users'] = [];
  let cursor: string | null | undefined;
  for (let i = 0; i < 20; i++) {
    const p = await page(`?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...p.users);
    cursor = p.nextCursor;
    if (!cursor) return out;
  }
  throw new Error('the cursor never ends');
}

beforeAll(async () => {
  stubTurnstile();
  const adminId = await seedUser({ email: 'boss@example.com', password: PW });
  await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(adminId).run();
  await putRole(await seedUser({ email: 'support@example.com', password: PW }), 'user_support');
  await putRole(await seedUser({ email: 'auditor@example.com', password: PW }), 'auditor');
  // Imported together: many accounts share one creation time (three times in all), so only the id decides their order.
  await d1.exec(`
    INSERT INTO users (id, email, display_name, is_active, deleted_at, created_at, updated_at)
    SELECT 'bulk-' || lpad(n::text, 3, '0'), 'bulk' || n || '@example.com', 'Bulk ' || n,
           CASE WHEN n % 10 IN (1, 2) THEN 0 ELSE 1 END, CASE WHEN n % 10 = 2 THEN 5 END, 1000 + n % 3, 1
    FROM generate_series(1, ${BULK}) n`);
  admin = await login('boss@example.com', PW);
  support = await login('support@example.com', PW);
  auditor = await login('auditor@example.com', PW);
  const rows = await d1.prepare('SELECT id FROM users ORDER BY created_at DESC, id DESC').all<{ id: string }>();
  all = rows.results.map((r) => r.id);
});
beforeEach(() => {
  stubTurnstile();
});
afterEach(() => vi.restoreAllMocks());

describe('GET /admin/users for a platform administrator', () => {
  it('lists everyone without a search, newest first, with the total', async () => {
    const first = await page('');
    expect(first.total).toBe(BULK + 3);
    expect(first.users.map((u) => u.id)).toEqual(all.slice(0, 50));
    expect(first.nextCursor).toBeTruthy();
  });

  it('pages through accounts created at the same moment without skipping or repeating one', async () => {
    expect((await walk('')).map((u) => u.id)).toEqual(all);
  });

  it('keeps its place when an account is created between two pages', async () => {
    const first = await page('');
    await d1
      .prepare(
        "INSERT INTO users (id, email, display_name, created_at, updated_at) VALUES ('late', 'late@example.com', 'Late', 9000, 9000)",
      )
      .run();
    const second = await page(`?cursor=${encodeURIComponent(first.nextCursor ?? '')}`);
    await d1.prepare("DELETE FROM users WHERE id = 'late'").run();
    expect(second.users.map((u) => u.id)).toEqual(all.slice(50, 100));
  });

  it('narrows the same list by state', async () => {
    const locked = await walk('state=locked');
    expect(locked).toHaveLength(BULK / 10);
    expect(locked.every((u) => !u.isActive && !u.deleted)).toBe(true);
    expect((await page('?state=locked')).total).toBe(BULK / 10);
    const deleted = await walk('state=deleted');
    expect(deleted).toHaveLength(BULK / 10);
    expect(deleted.every((u) => u.deleted)).toBe(true);
    const active = await walk('state=active');
    expect(active).toHaveLength(BULK + 3 - (2 * BULK) / 10);
    expect(active.every((u) => u.isActive && !u.deleted)).toBe(true);
  });

  it('narrows the same list by a search, with its own total and pages', async () => {
    expect((await page('?q=bulk')).total).toBe(BULK);
    expect((await walk('q=bulk')).map((u) => u.id)).toEqual(all.filter((id) => id.startsWith('bulk-')));
    expect(await walk('q=bulk&state=locked')).toHaveLength(BULK / 10);
  });

  it('refuses a one-letter search, an unknown state and a cursor it did not make', async () => {
    for (const q of ['?q=a', '?state=banned', '?cursor=x', '?cursor=.', '?cursor=1e999.a', '?cursor=99999999999999999999.a', '?cursor=12.'])
      expect([q, (await get(q, admin)).status]).toEqual([q, 400]);
  });

  it('records that the list was read, never what was searched or where the page began', async () => {
    const events = async () =>
      (
        await d1
          .prepare(
            "SELECT action, detail_json FROM audit_events WHERE action IN ('admin.users_listed', 'admin.users_searched') ORDER BY at, id",
          )
          .all<{ action: string; detail_json: string }>()
      ).results;
    const before = (await events()).length;
    const first = await page('?state=active');
    await page(`?state=active&cursor=${encodeURIComponent(first.nextCursor ?? '')}`);
    await page('?q=bulk1');
    const rows = (await events()).slice(before);
    expect(rows.map((r) => r.action)).toEqual(['admin.users_listed', 'admin.users_listed', 'admin.users_searched']);
    expect(JSON.parse(rows[0]?.detail_json ?? '')).toEqual({ matches: 50, state: 'active' });
    expect(JSON.stringify(rows)).not.toContain('bulk');
  });

  it('reads a page from the index, not by sorting the whole table', async () => {
    const plan = await createDb(env.UNIAUTH_DB).transaction(async (tx) => {
      // The test table is tiny: keep the planner from preferring a scan plus a sort just because of that.
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      return await tx.execute(
        sql`EXPLAIN SELECT id FROM users WHERE (created_at, id) < (1001, 'bulk-050') ORDER BY created_at DESC, id DESC LIMIT 51`,
      );
    });
    expect(JSON.stringify(plan)).toContain('ix_users_created');
    expect(JSON.stringify(plan)).not.toContain('Sort');
  });
});

describe('GET /admin/users for the other holders of users.read', () => {
  it('still wants a search of two characters: no listing, by any parameter', async () => {
    const cursor = encodeURIComponent((await page('')).nextCursor ?? '');
    for (const cookie of [support, auditor])
      for (const q of ['', '?q=', '?q=%20%20', '?q=b', '?state=locked', `?cursor=${cursor}`]) {
        expect([q, (await get(q, cookie)).status]).toEqual([q, 400]);
      }
  });

  it('answers a search with the newest 50 only: no total, no further page, no state filter', async () => {
    const cursor = encodeURIComponent((await page('?q=bulk')).nextCursor ?? '');
    for (const cookie of [support, auditor]) {
      const found = await page('?q=bulk', cookie);
      expect(found.users).toHaveLength(50);
      expect(Object.keys(found)).toEqual(['users']);
      for (const extra of ['&state=locked', `&cursor=${cursor}`]) expect((await get(`?q=bulk${extra}`, cookie)).status).toBe(403);
    }
  });
});
