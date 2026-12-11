/**
 * Migrations 0011-0013 applied to a COPY of existing data (a second D1 database): the first ten migrations first (including 0008,
 * which rebuilt `users`), realistic rows, then the new ones. Nothing is lost, the old locks get a sanction row, versions start at 0.
 */
import { applyD1Migrations, type D1Migration } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

const migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
const db = (env as unknown as { MIGRATION_DB: D1Database }).MIGRATION_DB;
const upto = (n: number) => migrations.filter((m) => Number.parseInt(m.name.slice(0, 4), 10) <= n);
const only = (a: number, b: number) =>
  migrations.filter((m) => Number.parseInt(m.name.slice(0, 4), 10) >= a && Number.parseInt(m.name.slice(0, 4), 10) <= b);
const one = async <T>(sql: string, ...binds: unknown[]) =>
  db
    .prepare(sql)
    .bind(...binds)
    .first<T>();

describe('0011-0013 on existing data', () => {
  it('keeps every row, backfills old locks as security locks, starts versions at 0 and keeps the triggers', async () => {
    expect(migrations.map((m) => m.name.slice(0, 4))).toEqual([
      '0001',
      '0002',
      '0003',
      '0004',
      '0005',
      '0006',
      '0007',
      '0008',
      '0009',
      '0010',
      '0011',
      '0012',
      '0013',
    ]);
    await applyD1Migrations(db, upto(10));

    // Realistic data as it exists before this change.
    await db.batch([
      db.prepare(
        "INSERT INTO users (id, email, display_name, locale, is_active, lock_reason, created_at, updated_at) VALUES ('ok', 'ok@x.test', 'Ok', 'zh-HK', 1, NULL, 1, 1)",
      ),
      db.prepare(
        "INSERT INTO users (id, email, display_name, locale, is_active, lock_reason, created_at, updated_at) VALUES ('locked', 'locked@x.test', 'Locked', 'en', 0, 'phishing report', 1, 5000)",
      ),
      db.prepare(
        "INSERT INTO users (id, email, display_name, is_active, created_at, updated_at, deleted_at) VALUES ('gone', 'gone@x.test', 'Gone', 0, 1, 1, 9)",
      ),
      db.prepare(
        "INSERT INTO users (id, email, display_name, is_platform_admin, created_at, updated_at) VALUES ('adm', 'adm@x.test', 'Adm', 1, 1, 1)",
      ),
      db.prepare(
        "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES ('r1', 'ok', 'unibooks_admin', 'global', '', 1)",
      ),
      db.prepare("INSERT INTO user_consents (user_id, document, version, accepted_at) VALUES ('ok', 'cycleuni', '1', 1)"),
      db.prepare("INSERT INTO audit_events (id, at, actor_kind, action) VALUES ('a1', 1, 'user', 'auth.login')"),
    ]);
    const before = await one<{ n: number }>(
      'SELECT (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM staff_roles) + (SELECT COUNT(*) FROM user_consents) + (SELECT COUNT(*) FROM audit_events) AS n',
    );
    expect(before?.n).toBe(7);
    // The audit index exists before 0013.
    expect(await one("SELECT name FROM sqlite_master WHERE name = 'ix_audit_action'")).not.toBeNull();

    await applyD1Migrations(db, only(11, 13));

    expect(
      (
        await one<{ n: number }>(
          'SELECT (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM staff_roles) + (SELECT COUNT(*) FROM user_consents) + (SELECT COUNT(*) FROM audit_events) AS n',
        )
      )?.n,
    ).toBe(7);
    expect(await one<{ locale: string }>("SELECT locale FROM users WHERE id = 'ok'")).toEqual({ locale: 'zh-HK' });
    const versions = (await db.prepare('SELECT id, standing_version AS v FROM users ORDER BY id').all<{ id: string; v: number }>()).results;
    expect(versions.every((r) => r.v === 0)).toBe(true);

    // The one old-style lock got a security_lock that carries the operator's text as the INTERNAL note; the deleted account got none.
    const rows = (
      await db
        .prepare('SELECT user_id, kind, reason_code, public_note, internal_note, starts_at, expires_at, lifted_at FROM account_sanctions')
        .all()
    ).results;
    expect(rows).toEqual([
      {
        user_id: 'locked',
        kind: 'security_lock',
        reason_code: 'security',
        public_note: null,
        internal_note: 'phishing report',
        starts_at: 5000,
        expires_at: null,
        lifted_at: null,
      },
    ]);

    // 0013: the index is gone, the others stay.
    expect(await one("SELECT name FROM sqlite_master WHERE name = 'ix_audit_action'")).toBeNull();
    expect(await one("SELECT name FROM sqlite_master WHERE name = 'ix_audit_at'")).not.toBeNull();

    // Triggers work on the migrated data: a new role bumps the version of its person only.
    await db
      .prepare(
        "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES ('r2', 'adm', 'terms_editor', 'global', '', 2)",
      )
      .run();
    expect(await one("SELECT standing_version AS v FROM users WHERE id = 'adm'")).toEqual({ v: 1 });
    expect(await one("SELECT standing_version AS v FROM users WHERE id = 'ok'")).toEqual({ v: 0 });
  });

  it('a column swap on users (the 0008 technique) keeps the triggers; a table rebuild drops them (why the migrations warn)', async () => {
    const triggers = async (table: string) =>
      (
        await db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").bind(table).all<{ name: string }>()
      ).results.map((r) => r.name);
    expect(await triggers('users')).toEqual(['trg_standing_users']);
    await db.batch([
      db.prepare("ALTER TABLE users ADD COLUMN swap_new TEXT NOT NULL DEFAULT 'x'"),
      db.prepare('ALTER TABLE users DROP COLUMN swap_new'),
    ]);
    expect(await triggers('users')).toEqual(['trg_standing_users']);

    // A rebuild (create / copy / drop / rename), shown on a scratch table with the same kind of trigger.
    await db.batch([
      db.prepare('CREATE TABLE scratch (id TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0)'),
      db.prepare('CREATE TRIGGER scratch_trg AFTER INSERT ON scratch BEGIN UPDATE scratch SET v = v + 1 WHERE id = NEW.id; END'),
    ]);
    expect(await triggers('scratch')).toEqual(['scratch_trg']);
    await db.batch([
      db.prepare('CREATE TABLE scratch_new AS SELECT * FROM scratch'),
      db.prepare('DROP TABLE scratch'),
      db.prepare('ALTER TABLE scratch_new RENAME TO scratch'),
    ]);
    expect(await triggers('scratch')).toEqual([]);
  });
});
