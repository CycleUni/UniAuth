/** `getStanding` and the snapshot (docs/11-standing-sync.md §4-§5): shape, per-product filtering, dormancy, privacy, equivalence with the old RPCs. */
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Standing, StandingResult } from '../src/rpc/types';
import { books, booksIn, cou, couIn, data, production, putPasskey, putRole, seedUser, versionOf } from './helpers';
import { importSchools } from '../src/services/schools';

const NTU = { name: 'Standing U', email_domain: 'standing-u.edu.tw', region: 'TW', code: 'STU', city: 'TPE' };
const HKU = { name: 'Standing HK', email_domain: 'standing-hk.edu.hk', region: 'HK', code: 'STH', city: 'HKI' };
let n = 0;
const person = async (label = 'p') => seedUser({ email: `${label}${++n}@standing.test`, password: 'right-password' });
const get = async (userId: string, client: ReturnType<typeof books> | ReturnType<typeof cou> = books()) =>
  data<StandingResult>(await client.getStanding({ userId }));

beforeAll(async () => {
  await importSchools(env, [NTU, HKU], true);
});

describe('getStanding: states', () => {
  it('answers not_found as a status, not an error', async () => {
    const s = await get('nobody');
    expect(s).toMatchObject({ userId: 'nobody', status: 'not_found', version: 0, tokenVersion: 0, restriction: null });
    expect(s.user).toBeUndefined();
    expect(s.staff).toEqual({ roles: [], permissions: {}, dormant: false });
  });

  it('an ordinary account is ok with its profile, a version and the terms of the two documents this product needs', async () => {
    const id = await person();
    const s = await get(id);
    expect(s).toMatchObject({ userId: id, status: 'ok', restriction: null, version: 0, user: { id, hasPassword: true } });
    expect(Object.keys(s.terms.current).sort()).toEqual(['cycleuni', 'unibooks']);
    expect(s.terms.accepted).toEqual({ cycleuni: null, unibooks: null });
    expect(s.school).toEqual({ promptedAt: null, declared: [], verifications: [] });
    // The other product asks for ITS document.
    expect(Object.keys((await get(id, cou())).terms.current).sort()).toEqual(['cycleuni', 'unicou']);
  });

  it('terms: accepted is the current version when held, null when not; the version goes up on accepting only', async () => {
    const id = await person();
    const before = await versionOf(id);
    const cur = (await get(id)).terms.current.cycleuni?.version ?? '';
    await books().acceptConsents({ userId: id, documents: [{ document: 'cycleuni', version: cur }] });
    const s = await get(id);
    expect(s.terms.accepted).toEqual({ cycleuni: cur, unibooks: null });
    expect(s.version).toBeGreaterThan(before);
  });

  it('deleted and locked accounts carry no staff and no school state', async () => {
    const id = await person();
    await putRole(id, 'unibooks_admin');
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, 'TW', 'TW-STU', 1, 1)",
    )
      .bind(id)
      .run();
    expect((await get(id)).staff.roles).toHaveLength(1);
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    const locked = await get(id);
    // An old-style lock (is_active = 0, no sanction row) is read as a security lock with the generic reason.
    expect(locked).toMatchObject({
      status: 'locked',
      restriction: { kind: 'security_lock', reasonCode: 'security', publicNote: null, expiresAt: null, appealUrl: null },
      staff: { roles: [], permissions: {}, dormant: false },
      school: { declared: [], verifications: [] },
    });
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_active = 0, deleted_at = 5 WHERE id = ?').bind(id).run();
    expect(await get(id)).toMatchObject({ status: 'deleted', restriction: null });
  });
});

describe('getStanding: roles are filtered per product', () => {
  it('a product never sees another product’s roles, nor the platform_admin role', async () => {
    const id = await person();
    await putRole(id, 'unibooks_staff', 'region', 'TW');
    await putRole(id, 'unicou_school_admin', 'school', 'TW-STU');
    await putRole(id, 'student_id_reviewer', 'global');
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
    const b = await get(id, books());
    const c = await get(id, cou());
    expect(b.staff.roles).toEqual([{ role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' }]);
    expect(b.staff.permissions).toEqual({ 'unibooks.staff': { global: false, regions: ['TW'], schools: [] } });
    expect(c.staff.roles).toEqual([{ role: 'unicou_school_admin', scopeType: 'school', scopeValue: 'TW-STU' }]);
    for (const s of [b, c]) expect(JSON.stringify(s)).not.toMatch(/student_id_reviewer|platform_admin|student_id\.review/);
    expect(JSON.stringify(b)).not.toContain('unicou');
    expect(JSON.stringify(c)).not.toContain('unibooks_');
  });
});

describe('getStanding: dormant staff powers (production, no passkey)', () => {
  it('holds roles but has no passkey → roles and permissions are empty and dormant is true; registering one wakes them', async () => {
    const prod = production();
    const id = await person();
    await putRole(id, 'unibooks_admin');
    const asleep = data<StandingResult>(await booksIn(prod).getStanding({ userId: id }));
    expect(asleep.staff).toEqual({ roles: [], permissions: {}, dormant: true });
    // getStaffScopes agrees (it is what the products call today).
    expect(data(await booksIn(prod).getStaffScopes({ userId: id }))).toMatchObject({ roles: [], permissions: {}, dormant: true });

    await putPasskey(id);
    const awake = data<StandingResult>(await booksIn(prod).getStanding({ userId: id }));
    expect(awake.staff.dormant).toBe(false);
    expect(awake.staff.roles.map((r) => r.role)).toEqual(['unibooks_admin']);
    expect(awake.version).toBeGreaterThan(asleep.version);
  });

  it('is decided per product: roles in UniCou do not make a UniBooks snapshot dormant (and say nothing about them)', async () => {
    const prod = production();
    const id = await person();
    await putRole(id, 'unicou_admin');
    expect(data<StandingResult>(await booksIn(prod).getStanding({ userId: id })).staff).toEqual({
      roles: [],
      permissions: {},
      dormant: false,
    });
    expect(data<StandingResult>(await couIn(prod).getStanding({ userId: id })).staff.dormant).toBe(true);
  });

  it('outside production nothing is dormant', async () => {
    const id = await person();
    await putRole(id, 'unibooks_admin');
    expect((await get(id)).staff).toMatchObject({ dormant: false, roles: [{ role: 'unibooks_admin' }] });
  });
});

describe('getStanding: school state without address or number', () => {
  it('mirrors declared schools and verifications, never the campus address or student number', async () => {
    const id = await person();
    await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare(
        "INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, 'TW', 'TW-STU', 1, 7)",
      ).bind(id),
      env.UNIAUTH_DB.prepare(
        "INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, student_number, is_manual, verified_at, expires_at, is_active, created_at, updated_at) VALUES ('v1', ?, 'TW', 'TW-STU', 'secret.student@standing-u.edu.tw', 'student_id', 'B01234567', 0, 10, 99999999999999, 1, 10, 10)",
      ).bind(id),
      env.UNIAUTH_DB.prepare('UPDATE users SET school_prompted_at = 3 WHERE id = ?').bind(id),
    ]);
    const s = await get(id);
    expect(s.school).toEqual({
      promptedAt: 3,
      declared: [{ regionCode: 'TW', schoolId: 'TW-STU', updatedAt: 7 }],
      verifications: [
        {
          id: 'v1',
          regionCode: 'TW',
          schoolId: 'TW-STU',
          method: 'student_id',
          verifiedAt: 10,
          lastReverifiedAt: null,
          expiresAt: 99999999999999,
          active: true,
          live: true,
        },
      ],
    });
    expect(JSON.stringify(s)).not.toMatch(/secret\.student|B01234567|edu_?[eE]mail|student_?[nN]umber/);
    // The person's own screen still gets them from getSchoolStatus.
    const own = data(await books().getSchoolStatus({ userId: id }));
    expect(own.verifications[0]).toMatchObject({ eduEmail: 'secret.student@standing-u.edu.tw', studentNumber: 'B01234567' });
  });
});

describe('getStanding agrees with the RPCs it replaces', () => {
  it('status, tokenVersion, consent state, staff scopes and school state match checkSession, getStaffScopes and getSchoolStatus', async () => {
    const id = await person();
    await putRole(id, 'unibooks_staff', 'region', 'HK');
    await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare(
        "INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, 'HK', 'HK-STH', 1, 7)",
      ).bind(id),
      env.UNIAUTH_DB.prepare('UPDATE users SET token_version = 4 WHERE id = ?').bind(id),
    ]);
    const s = await get(id);
    const old = data(await books().checkSession({ userId: id }));
    const roles = data(await books().getStaffScopes({ userId: id }));
    const school = data(await books().getSchoolStatus({ userId: id }));
    expect(s.status).toBe(old.status);
    expect(s.tokenVersion).toBe(old.tokenVersion);
    expect(s.user).toEqual(old.user);
    const outdated = Object.keys(s.terms.current).some(
      (d) => s.terms.accepted[d as 'cycleuni'] !== s.terms.current[d as 'cycleuni']?.version,
    );
    expect(outdated).toBe(old.consentsOutdated);
    expect(s.staff.roles).toEqual(roles.roles);
    expect(s.staff.permissions).toEqual(roles.permissions);
    expect(s.school.declared).toEqual(school.declared);
    expect(s.school.promptedAt).toBe(school.promptedAt);
    expect(s.school.verifications).toEqual(school.verifications.map(({ eduEmail: _e, studentNumber: _n, ...rest }) => rest));
  });
});

describe('the version', () => {
  const fresh = async () => {
    const id = await person();
    return { id, v: () => versionOf(id) };
  };
  it('a snapshot is one version of the person: roles written at version N are in the snapshot that says N', async () => {
    const { id } = await fresh();
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      await putRole(id, 'unibooks_staff', 'region', i % 2 ? 'TW' : 'HK').catch(() => undefined);
      const s = await get(id);
      seen.add(`${s.version}:${s.staff.roles.length}`);
    }
    // version and role count move together: never two snapshots with the same version and a different content.
    const byVersion = new Map<string, string>();
    for (const x of seen) {
      const [v, r] = x.split(':') as [string, string];
      expect(byVersion.get(v) ?? r).toBe(r);
      byVersion.set(v, r);
    }
  });
  it('a stale snapshot cannot win: applying "higher version wins" to snapshots in any order ends at the newest content', async () => {
    const { id } = await fresh();
    const snaps: Standing[] = [await get(id)];
    await putRole(id, 'unibooks_staff', 'region', 'TW');
    snaps.push(await get(id));
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    snaps.push(await get(id));
    const apply = (order: number[]) => {
      let mirror: Standing | null = null;
      for (const i of order) {
        const s = snaps[i] as Standing;
        if (mirror === null || s.version > mirror.version) mirror = s;
      }
      return mirror;
    };
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
      [1, 2, 0],
      [2, 0, 1],
      [2, 2, 1, 1, 0],
    ]) {
      expect(apply(order)).toMatchObject({ status: 'locked', staff: { roles: [] } });
    }
  });
});
