/**
 * What the code relies on from runBatch (src/db/index.ts) on Postgres, as d1-assumptions.test.ts did for D1's batch: one transaction,
 * results shaped like single awaits, all or nothing, and reads that see one moment. Also the Queue message-size probe (docs/11 §4).
 */
import { env } from 'cloudflare:workers';
import { count, desc, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb, isUnique, rawStatement, runBatch, setQueryProbe, staffRoles, users, withDb, writtenRows } from '../src/db';
import { putRole, seedUser, versionOf } from './helpers';
import { d1 } from './pg';

const db = () => createDb(env.UNIAUTH_DB);

describe('runBatch', () => {
  it('returns what each statement alone returns, and a later statement sees the earlier one', async () => {
    const id = await seedUser({ email: 'batch-a@example.com' });
    const [updated, read, roles] = await runBatch(db(), [
      db().update(users).set({ displayName: 'Renamed' }).where(eq(users.id, id)),
      db().select({ name: users.displayName, v: users.standingVersion }).from(users).where(eq(users.id, id)),
      db().select({ n: count() }).from(staffRoles).where(eq(staffRoles.userId, id)),
    ]);
    expect(writtenRows(updated)).toBe(1);
    expect(read).toEqual([{ name: 'Renamed', v: 0 }]);
    expect(roles).toEqual([{ n: 0 }]);
  });

  it('a failing statement rolls the whole batch back, trigger bumps included, and the unique error comes through', async () => {
    const id = await seedUser({ email: 'batch-b@example.com' });
    await putRole(id, 'platform_admin');
    const v = await versionOf(id);
    const role = { userId: id, role: 'platform_admin', scopeType: 'global' as const, scopeValue: '', createdAt: 1 };
    const error = await runBatch(db(), [
      db().update(users).set({ displayName: 'Never' }).where(eq(users.id, id)),
      db()
        .insert(staffRoles)
        .values({ id: crypto.randomUUID(), ...role }),
    ]).catch((e: unknown) => e);
    expect(isUnique(error)).toBe(true);
    expect(await versionOf(id)).toBe(v);
    const row = await d1.prepare('SELECT display_name FROM users WHERE id = ?').bind(id).first<{ display_name: string }>();
    expect(row?.display_name).toBe('batch-b');
  });

  /** Statements sent (BEGIN and COMMIT too) while `fn` runs with its own client. */
  const sentBy = async (fn: (d: ReturnType<typeof db>) => Promise<void>): Promise<string[]> => {
    const sent: string[] = [];
    setQueryProbe({ query: (q) => sent.push(q), batch: () => undefined });
    try {
      await withDb(undefined, () => fn(db()));
    } finally {
      setQueryProbe(undefined);
    }
    return sent;
  };

  it('reads alone go as ONE statement, and each result is what awaiting it alone gives', async () => {
    const id = await seedUser({ email: 'batch-d@example.com' });
    await d1.prepare("UPDATE users SET display_name = 'It''s $1 \"q\" \\ 🎓 名' WHERE id = ?").bind(id).run();
    const T = 1_790_000_000_123;
    for (const scope of ['TW-B', 'TW-A']) await putRole(id, 'unicou_school_admin', 'school', scope);
    const reads = (d: ReturnType<typeof db>) =>
      [
        // Every column of the widest table: text, bigint, nulls.
        d.select().from(users).where(eq(users.id, id)),
        d
          .select({
            n: count(),
            yes: sql<boolean>`bool_or(${users.id} = ${id})`,
            no: sql<boolean>`${1} = 2`,
            none: sql<null>`NULL`,
            big: sql<number>`${T}::bigint`,
            ratio: sql<number>`1.25::numeric`,
            literal: sql<string>`'$1 kept'`,
          })
          .from(users)
          .where(eq(users.id, id)),
        d
          .select({ scope: staffRoles.scopeValue, name: users.displayName })
          .from(staffRoles)
          .innerJoin(users, eq(users.id, staffRoles.userId))
          .where(eq(staffRoles.userId, id))
          .orderBy(desc(staffRoles.scopeValue)),
        d.select().from(users).leftJoin(staffRoles, eq(staffRoles.id, 'nobody')).where(eq(users.id, id)),
        d.select({ id: users.id }).from(users).where(eq(users.id, 'nobody')),
      ] as const;
    const alone: unknown[] = [];
    await sentBy(async (d) => {
      for (const q of reads(d)) alone.push(await q);
    });
    let batched: unknown[] = [];
    const sent = await sentBy(async (d) => {
      batched = await runBatch(d, reads(d));
    });
    expect(sent).toHaveLength(1);
    expect(batched).toEqual(alone);
    expect(batched[1]).toEqual([{ n: 1, yes: true, no: false, none: null, big: T, ratio: 1.25, literal: '$1 kept' }]);
    expect(batched[2]).toMatchObject([{ scope: 'TW-B', name: `It's $1 "q" \\ 🎓 名` }, { scope: 'TW-A' }]);
    expect(batched[3]).toMatchObject([{ staff_roles: null }]);
    expect(batched[4]).toEqual([]);
  });

  it('one statement goes alone; a lock or a raw read keeps the transaction; reads that cannot merge keep one snapshot', async () => {
    const id = await seedUser({ email: 'batch-e@example.com' });
    const one = await sentBy(async (d) => {
      const [done] = await runBatch(d, [d.update(users).set({ displayName: 'One' }).where(eq(users.id, id))]);
      expect(writtenRows(done)).toBe(1);
    });
    expect(one).toHaveLength(1);
    const plain = (d: ReturnType<typeof db>) => d.select({ id: users.id }).from(users).where(eq(users.id, id));
    const locked = await sentBy(async (d) => {
      expect(await runBatch(d, [plain(d), plain(d).for('update')]).catch(() => 'refused')).toBe('refused');
    });
    expect(locked[0]).toContain('REPEATABLE READ READ ONLY');
    const raw = await sentBy(async (d) => {
      const [a, b] = await runBatch(d, [plain(d), rawStatement(d, sql`SELECT id FROM users WHERE id = ${id}`)]);
      expect([a, [...(b as { id: string }[])]]).toEqual([[{ id }], [{ id }]]);
    });
    expect(raw).toHaveLength(4);
    expect(raw[0]).toContain('REPEATABLE READ READ ONLY');
  });

  it('a batch of reads sees one moment while writers run (a version and the rows behind it always agree)', async () => {
    const id = await seedUser({ email: 'batch-c@example.com' });
    const base = await versionOf(id);
    const writers = Array.from({ length: 20 }, (_, i) => putRole(id, 'unicou_school_admin', 'school', `TW-${i}`));
    const bad: string[] = [];
    const readers = Array.from({ length: 40 }, async () => {
      const [[u], [r]] = await runBatch(db(), [
        db().select({ v: users.standingVersion }).from(users).where(eq(users.id, id)),
        db().select({ n: count() }).from(staffRoles).where(eq(staffRoles.userId, id)),
      ]);
      if ((u?.v ?? -1) - base !== r?.n) bad.push(`${u?.v}/${r?.n}`);
    });
    await Promise.all([...writers, ...readers]);
    expect(bad).toEqual([]);
    expect(await versionOf(id)).toBe(base + 20);
  });
});

describe('Queue message size (docs/11 §4)', () => {
  const send = (bytes: number) =>
    env.UNIAUTH_EVENTS_UNIBOOKS.send({
      type: 'consent.changed',
      document: 'x'.repeat(bytes),
      version: '1',
      publishedAt: 1,
      eventId: 'e',
      at: 1,
      v: 1,
    });

  it('reports what the local Queue accepts and refuses around the documented 128 KB limit', async () => {
    const outcome: Record<number, string> = {};
    for (const kb of [2, 64, 120, 127, 129, 200]) {
      try {
        await send(kb * 1000);
        outcome[kb] = 'accepted';
      } catch (e) {
        outcome[kb] = `refused: ${e instanceof Error ? e.message.slice(0, 80) : 'unknown'}`;
      }
    }
    console.info('queue size probe', JSON.stringify(outcome));
    expect(outcome[2]).toBe('accepted');
    expect(outcome[64]).toBe('accepted');
  });
});
