/**
 * What the code relies on from runBatch (src/db/index.ts) on Postgres, as d1-assumptions.test.ts did for D1's batch: one transaction,
 * results shaped like single awaits, all or nothing, and reads that see one moment. Also the Queue message-size probe (docs/11 §4).
 */
import { env } from 'cloudflare:workers';
import { count, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb, isUnique, runBatch, staffRoles, users, writtenRows } from '../src/db';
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
