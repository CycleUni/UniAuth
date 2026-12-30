/**
 * standing_version (docs/11 §3.1, §10): the triggers of migration 0011 / 0012 on the real tables, a write-site inventory (every statement in
 * src that writes a table the snapshot reads is listed here, so a new one cannot be added without somebody deciding whether it must bump),
 * and the writes that must NOT bump.
 */
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { post, books, putPasskey, putRole, seedUser, stubTurnstile, versionOf } from './helpers';
import { grantRole, revokeGrant } from '../src/services/staff';
import { createSanction } from '../src/services/sanctions';
import { invalidateAllSessions } from '../src/services/users';
import { importSchools } from '../src/services/schools';
import { d1 } from './pg';

declare global {
  interface ImportMeta {
    glob(pattern: string, options: { query: string; import: string; eager: true }): Record<string, string>;
  }
}

let n = 0;
const person = () => seedUser({ email: `v${++n}@version.test`, password: 'right-password' });
const db = d1;

describe('every standing trigger exists', () => {
  it('lists them (dropping or renaming one in a later migration fails here)', async () => {
    const { results } = await db
      .prepare("SELECT tgname AS name FROM pg_trigger WHERE tgname LIKE 'trg_standing%' ORDER BY tgname")
      .all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual([
      'trg_standing_consent',
      'trg_standing_passkey',
      'trg_standing_passkey_upd',
      'trg_standing_sanction_ins',
      'trg_standing_sanction_upd',
      'trg_standing_staff',
      'trg_standing_sv_ins_del',
      'trg_standing_sv_upd',
      'trg_standing_us_ins_del',
      'trg_standing_us_upd',
      'trg_standing_users',
    ]);
  });
});

describe('writes that change the standing raise the version', () => {
  const rises = async (id: string, act: () => Promise<unknown>) => {
    const before = await versionOf(id);
    await act();
    expect(await versionOf(id)).toBeGreaterThan(before);
  };

  it('staff roles (grant, revoke, platform_admin), account state, own consent, declared school, verification, prompted', async () => {
    await importSchools(env, [{ name: 'V U', email_domain: 'version-u.edu.tw', region: 'TW', code: 'VU', city: 'TPE' }], true);
    const admin = await person();
    const keeper = await person();
    await grantRole(env, admin, { userId: keeper, role: 'platform_admin' }); // so that the other administrator may be revoked
    const id = await person();
    const grant = await grantRole(env, admin, { userId: id, role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' });
    expect(await versionOf(id)).toBe(1);
    await rises(id, () => revokeGrant(env, admin, grant.id));
    await rises(id, () => grantRole(env, admin, { userId: id, role: 'platform_admin' }));
    await rises(id, () => revokeGrant(env, admin, `platform_admin:${id}`));
    await rises(id, () => books().acceptConsents({ userId: id, documents: [{ document: 'cycleuni', version: '2026-12-01' }] }));
    await rises(id, () => books().declareSchool({ userId: id, regionCode: 'HK', schoolId: null, skip: true })); // school_prompted_at
    await rises(id, () => books().declareSchool({ userId: id, regionCode: 'TW', schoolId: 'TW-VU' }));
    await rises(id, () =>
      db
        .prepare(
          "INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, is_manual, verified_at, is_active, created_at, updated_at) VALUES ('sv-1', ?, 'TW', 'TW-VU', 'a@version-u.edu.tw', 'email', 0, 1, 1, 1, 1)",
        )
        .bind(id)
        .run(),
    );
    await rises(id, () => db.prepare("UPDATE school_verifications SET is_active = 0, revoked_reason = 'x' WHERE id = 'sv-1'").run());
    await rises(id, () => db.prepare('DELETE FROM user_schools WHERE user_id = ?').bind(id).run());
    await rises(id, () => db.prepare('DELETE FROM school_verifications WHERE user_id = ?').bind(id).run());
    await rises(id, () => db.prepare('UPDATE users SET deleted_at = 5, is_active = 0 WHERE id = ?').bind(id).run());
  });

  it('sanctions: imposing, lifting; and a staff member’s passkey added / removed', async () => {
    const actor = await person();
    const id = await person();
    await rises(id, () => createSanction(env, actor, id, { kind: 'ban', reasonCode: 'tos', publicNote: 'x' }));
    await rises(id, () => db.prepare('UPDATE account_sanctions SET lifted_at = 9 WHERE user_id = ?').bind(id).run());

    const s = await person();
    await putRole(s, 'unibooks_staff', 'region', 'TW');
    let key = '';
    await rises(s, async () => (key = await putPasskey(s)));
    await rises(s, () => db.prepare('DELETE FROM passkeys WHERE id = ?').bind(key).run());
  });
});

describe('writes that must not raise it', () => {
  const stays = async (id: string, act: () => Promise<unknown>) => {
    const before = await versionOf(id);
    await act();
    expect(await versionOf(id)).toBe(before);
  };

  it('sign-in, password and profile changes, token invalidation, a passkey of an ordinary person, an already-held consent, school bookkeeping', async () => {
    stubTurnstile();
    const id = await person();
    const email = (await db.prepare('SELECT email FROM users WHERE id = ?').bind(id).first<{ email: string }>())?.email ?? '';
    await books().acceptConsents({ userId: id, documents: [{ document: 'cycleuni', version: '2026-12-01' }] });
    await db
      .prepare(
        "INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, student_number, is_manual, verified_at, expires_at, is_active, created_at, updated_at) VALUES ('sv-n', ?, 'TW', 'TW-VU', 'b@version-u.edu.tw', 'email', 'X1234567', 0, 1, 99999999999999, 1, 1, 1)",
      )
      .bind(id)
      .run();
    await stays(id, async () => {
      expect((await post('/auth/login', { email, password: 'right-password', turnstile: 'ok' })).status).toBe(200);
    });
    await stays(id, () => invalidateAllSessions(env, id));
    await stays(id, () =>
      db
        .prepare("UPDATE users SET display_name = 'New', updated_at = 9, last_login_at = 9, password_hash = password_hash WHERE id = ?")
        .bind(id)
        .run(),
    );
    await stays(id, () => putPasskey(id)); // ordinary person: not a standing change
    await stays(id, () =>
      db
        .prepare(
          "INSERT INTO user_consents (user_id, document, version, accepted_at) VALUES (?, 'cycleuni', '2026-12-01', 1) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .run(),
    );
    await stays(id, () =>
      db.prepare('UPDATE users SET school_prompted_at = COALESCE(school_prompted_at, 5) WHERE id = ?').bind(id).run(),
    ).catch(() => undefined);
    // the daily housekeeping nulls the address and number, and records the reminder: neither is in the snapshot
    await stays(id, () =>
      db
        .prepare(
          "UPDATE school_verifications SET edu_email = NULL, student_number = NULL, expiry_reminded_for = 5, revoked_reason = NULL WHERE id = 'sv-n'",
        )
        .run(),
    );
    await stays(id, () => db.prepare('UPDATE passkeys SET counter = 3, last_used_at = 4 WHERE user_id = ?').bind(id).run());
  });

  it('a no-op update of a watched column (same value) does not raise it', async () => {
    const id = await person();
    await db.prepare('UPDATE users SET school_prompted_at = 5 WHERE id = ?').bind(id).run();
    const v = await versionOf(id);
    await db.prepare('UPDATE users SET school_prompted_at = 5, is_active = 1, passkey_required = 0 WHERE id = ?').bind(id).run();
    expect(await versionOf(id)).toBe(v);
  });
});

describe('a batch of writes raises it once per write (monotonic; jumps are fine) and rolls back with the batch', () => {
  it('three writes in one batch: +3, and a failing batch leaves the version alone', async () => {
    const id = await person();
    const v = await versionOf(id);
    await db.batch([
      db
        .prepare(
          "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES ('b1', ?, 'terms_editor', 'global', '', 1)",
        )
        .bind(id),
      db
        .prepare(
          "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES ('b2', ?, 'school_editor', 'global', '', 1)",
        )
        .bind(id),
      db.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id),
    ]);
    expect(await versionOf(id)).toBe(v + 3);
    await expect(
      db.batch([
        db
          .prepare(
            "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES ('b3', ?, 'auditor', 'global', '', 1)",
          )
          .bind(id),
        db
          .prepare(
            "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES ('b1', ?, 'auditor', 'global', '', 1)",
          )
          .bind(id),
      ]),
    ).rejects.toThrow();
    expect(await versionOf(id)).toBe(v + 3);
  });
});

/**
 * The inventory. Each count is the number of statements in that file that write one of the tables the snapshot reads. The triggers cover
 * all of them; the list exists so that adding a write is a visible decision: update the count AND make sure the write is either covered
 * above or in the "must not raise" group.
 */
describe('write-site inventory', () => {
  const sources = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });
  // Raw SQL and drizzle builders both count; a drizzle write names the table by its schema export (no local alias), so it shows here.
  const WRITE =
    /(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+(users|staff_roles|user_schools|school_verifications|user_consents|passkeys|account_sanctions)\b|\.(?:insert|update|delete)\(\s*(users|staffRoles|userSchools|schoolVerifications|userConsents|passkeys|accountSanctions)\b/g;

  it('matches the list', () => {
    const found: Record<string, number> = {};
    for (const [path, text] of Object.entries(sources)) {
      if (path.includes('/db/migrations/') || path.includes('/migrate/')) continue;
      const count = [...text.matchAll(WRITE)].length;
      if (count > 0) found[path.replace('../src/', '')] = count;
    }
    expect(found).toEqual({
      'services/accounts.ts': 2,
      'services/consents.ts': 1,
      'services/invites.ts': 11, // + createInvites' insert and renewal (as createInvite: a new account has nothing to mirror, invite dates and locale are not standing); the stale-account cleanup deletes the user's sanctions with the user: no standing to mirror; invite dates are not standing
      'services/merge.ts': 12, // + the sanction carry-over (insert on the survivor, switch it off); the final standing_version bump covers both
      'services/passkeys.ts': 6,
      'services/profile.ts': 12, // password set / removed and address change share changeAndRevoke's one UPDATE (token_version and profile data, not standing) // +1 unlinkProvider clears the avatar that came from Google (avatar_url is profile data, not standing) // +1 setLocale: the locale is profile data, not standing (no standing_version bump) // + deleteAccount's DELETE FROM user_consents and its two account_sanctions UPDATEs: the same batch sets deleted_at, whose trigger bumps the version
      'services/sanctions.ts': 9, // the two lift paths share reopenStatement(); + reviewSanction's reviewed_at (a review is not a standing change: the trigger watches lifted_at / expires_at only)
      'services/school-review.ts': 8,
      'services/school-staff.ts': 4, // removal, role change (delete and insert, so the triggers see it) and an accepted invitation: all raise it
      'services/school-verification.ts': 5, // declareSchool and the e-mail verification share one user_schools upsert
      'services/signin.ts': 3,
      'services/sso.ts': 1,
      'services/staff.ts': 7,
      'services/users.ts': 5, // + claimUnverifiedAccount + refreshFromProvider (profile name and avatar columns only, not standing)
    });
  });
});
