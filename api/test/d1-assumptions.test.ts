/**
 * docs/11-standing-sync.md §14 listed three assumptions as unverified. This file runs them against the D1 that the vitest
 * Workers pool provides (workerd's D1 simulator on real SQLite). It uses scratch tables so it does not depend on the real
 * triggers (those have their own tests in standing-version.test.ts).
 *
 * What this can NOT show: production D1 (a remote service). The same statements must be applied once to a copy of the production D1 (export/import, never the live database); see docs/04 section 9.
 */
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';

const db = () => env.UNIAUTH_DB;
const version = async (id: string) => (await db().prepare('SELECT v FROM t_user WHERE id = ?').bind(id).first<{ v: number }>())?.v;

beforeAll(async () => {
  await db().batch([
    db().prepare(
      'CREATE TABLE t_user (id TEXT PRIMARY KEY, active INTEGER NOT NULL DEFAULT 1, note TEXT, prompted INTEGER, v INTEGER NOT NULL DEFAULT 0)',
    ),
    db().prepare('CREATE TABLE t_role (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, role TEXT NOT NULL, UNIQUE (user_id, role))'),
    // The exact trigger forms 0011 uses: AFTER UPDATE OF ... WHEN, and a trigger that updates the table it watches.
    db().prepare(
      `CREATE TRIGGER t_trg_user AFTER UPDATE OF active, prompted ON t_user
       WHEN OLD.active IS NOT NEW.active OR OLD.prompted IS NOT NEW.prompted
       BEGIN UPDATE t_user SET v = v + 1 WHERE id = NEW.id; END`,
    ),
    db().prepare('CREATE TRIGGER t_trg_ins AFTER INSERT ON t_role BEGIN UPDATE t_user SET v = v + 1 WHERE id = NEW.user_id; END'),
    db().prepare('CREATE TRIGGER t_trg_del AFTER DELETE ON t_role BEGIN UPDATE t_user SET v = v + 1 WHERE id = OLD.user_id; END'),
  ]);
});

describe('SQLite triggers in D1 (docs/11 §3.1)', () => {
  it('AFTER UPDATE OF ... WHEN fires only for a real change, and its own UPDATE of the same table does not loop', async () => {
    await db().prepare("INSERT INTO t_user (id) VALUES ('a')").run();
    expect(await version('a')).toBe(0);
    await db().prepare("UPDATE t_user SET active = 0 WHERE id = 'a'").run();
    expect(await version('a')).toBe(1);
    // Same value: the WHEN clause is false.
    await db().prepare("UPDATE t_user SET active = 0 WHERE id = 'a'").run();
    // A column that is not in the OF list: no trigger even though the value changes.
    await db().prepare("UPDATE t_user SET note = 'x' WHERE id = 'a'").run();
    expect(await version('a')).toBe(1);
    // COALESCE no-op (the shape of stampPrompted): first call sets, second leaves it.
    await db().prepare("UPDATE t_user SET prompted = COALESCE(prompted, 5) WHERE id = 'a'").run();
    await db().prepare("UPDATE t_user SET prompted = COALESCE(prompted, 9) WHERE id = 'a'").run();
    expect(await version('a')).toBe(2);
  });

  it('INSERT / DELETE triggers; INSERT OR IGNORE and ON CONFLICT DO NOTHING that insert nothing do not fire', async () => {
    await db().prepare("INSERT INTO t_user (id) VALUES ('b')").run();
    await db().prepare("INSERT INTO t_role VALUES ('r1', 'b', 'x')").run();
    expect(await version('b')).toBe(1);
    await db().prepare("INSERT OR IGNORE INTO t_role VALUES ('r2', 'b', 'x')").run();
    await db().prepare("INSERT INTO t_role VALUES ('r3', 'b', 'x') ON CONFLICT DO NOTHING").run();
    expect(await version('b')).toBe(1);
    await db().prepare("DELETE FROM t_role WHERE id = 'r1'").run();
    expect(await version('b')).toBe(2);
    // DELETE ... RETURNING (the shape of revokeGrant) fires too.
    await db().prepare("INSERT INTO t_role VALUES ('r4', 'b', 'y')").run();
    const row = await db().prepare("DELETE FROM t_role WHERE id = 'r4' RETURNING user_id").first<{ user_id: string }>();
    expect(row?.user_id).toBe('b');
    expect(await version('b')).toBe(4);
  });

  it('inside db.batch: each write bumps once (monotonic), and a later statement sees the earlier one', async () => {
    await db().prepare("INSERT INTO t_user (id) VALUES ('c')").run();
    const res = await db().batch([
      db().prepare("INSERT INTO t_role VALUES ('c1', 'c', 'x')"),
      db().prepare("INSERT INTO t_role VALUES ('c2', 'c', 'y')"),
      db().prepare("UPDATE t_user SET active = 0 WHERE id = 'c'"),
      db().prepare("SELECT v FROM t_user WHERE id = 'c'"),
      db().prepare("SELECT COUNT(*) AS n FROM t_role WHERE user_id = 'c'"),
    ]);
    expect((res[3]?.results[0] as { v: number }).v).toBe(3);
    expect((res[4]?.results[0] as { n: number }).n).toBe(2);
  });

  it('a failing statement rolls the whole batch back, bump included', async () => {
    await db().prepare("INSERT INTO t_user (id) VALUES ('d')").run();
    await expect(
      db().batch([
        db().prepare("INSERT INTO t_role VALUES ('d1', 'd', 'x')"),
        db().prepare("INSERT INTO t_role VALUES ('d1', 'd', 'dup-pk')"),
      ]),
    ).rejects.toThrow();
    expect(await version('d')).toBe(0);
    expect((await db().prepare("SELECT COUNT(*) AS n FROM t_role WHERE user_id = 'd'").first<{ n: number }>())?.n).toBe(0);
  });
});

describe('reads inside db.batch are one consistent snapshot (docs/11 §2-a)', () => {
  it('a reader batch never sees a version and a role list from different moments, while writers run', async () => {
    await db().prepare("INSERT INTO t_user (id) VALUES ('e')").run();
    // Invariant of the writers: v == number of role rows ever inserted for 'e' and still present (we only insert here).
    const writers = Array.from({ length: 40 }, (_, i) =>
      db().prepare('INSERT INTO t_role VALUES (?, ?, ?)').bind(`e${i}`, 'e', `r${i}`).run(),
    );
    const bad: string[] = [];
    const readers = Array.from({ length: 80 }, async () => {
      const [v, n] = await db().batch([
        db().prepare("SELECT v FROM t_user WHERE id = 'e'"),
        db().prepare("SELECT COUNT(*) AS n FROM t_role WHERE user_id = 'e'"),
      ]);
      const a = (v?.results[0] as { v: number }).v;
      const b = (n?.results[0] as { n: number }).n;
      if (a !== b) bad.push(`${a}/${b}`);
    });
    await Promise.all([...writers, ...readers]);
    expect(bad).toEqual([]);
    expect(await version('e')).toBe(40);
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
