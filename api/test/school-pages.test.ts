import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { importSchools } from '../src/services/schools';
import { API, books, call, captureMail, linkParams, login, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const NTU = {
  name: 'Pages University',
  email_domain: 'pg-ntu.edu.tw',
  email_domains: ['mail.pg-ntu.edu.tw'],
  region: 'TW',
  code: 'PGNTU',
  city: 'TPE',
  translations: { 'zh-TW': { name: '頁面大學' }, 'zh-HK': { name: '頁面大學（港）', city: 'x' } },
  google_domains: ['pg-ntu.edu.tw'],
};
const HKU = { name: 'Pages HK', email_domain: 'pg-hku.hk', region: 'HK', code: 'PGHKU', city: 'HKI' };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

beforeAll(async () => {
  await importSchools(env, [NTU, HKU], true);
});
beforeEach(() => {
  stubTurnstile();
});
afterEach(() => vi.restoreAllMocks());

describe('GET /schools', () => {
  it('is public and cacheable, lists active schools by region, names only', async () => {
    const res = await app.request(`${API}/schools?region=tw`, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300, stale-while-revalidate=3600');
    const body = await res.json<{ version: number; schools: Record<string, unknown>[] }>();
    const s = body.schools.find((x) => x.id === 'TW-PGNTU');
    expect(s).toEqual({
      id: 'TW-PGNTU',
      regionCode: 'TW',
      code: 'PGNTU',
      name: 'Pages University',
      translations: { 'zh-TW': { name: '頁面大學' }, 'zh-HK': { name: '頁面大學（港）' } },
    });
    expect(body.schools.every((x) => x.regionCode === 'TW')).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/email|google|domain/i);
    const all = await (await app.request(`${API}/schools`, {}, env)).json<{ schools: { id: string }[] }>();
    expect(all.schools.map((x) => x.id)).toEqual(expect.arrayContaining(['TW-PGNTU', 'HK-PGHKU']));
    // inactive ones are not listed
    await importSchools(env, [{ ...HKU, is_active: false }], true);
    const after = await (await app.request(`${API}/schools?region=HK`, {}, env)).json<{ schools: { id: string }[] }>();
    expect(after.schools.map((x) => x.id)).not.toContain('HK-PGHKU');
    await importSchools(env, [{ ...HKU, is_active: true }], true);
  });
});

describe('the school part of GET /me/overview', () => {
  it('needs a session; shows declared school, verification and student-ID request with names', async () => {
    expect((await call('GET', '/me/overview')).status).toBe(401);
    const email = 'pg-me@mail.pg-ntu.edu.tw';
    const id = await seedUser({ email, password: 'right-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    const cookie = await login(email, 'right-password');
    const { school: empty } = await (await call('GET', '/me/overview', undefined, cookie)).json<{ school: unknown }>();
    expect(empty).toMatchObject({ userId: id, declared: [], verifications: [], studentIdRequests: [], schools: {} });

    await books().declareSchool({ userId: id, regionCode: 'HK', schoolId: 'HK-PGHKU' });
    expect(await books().startSchoolEmailVerification({ userId: id, eduEmail: email })).toMatchObject({
      ok: true,
      data: { status: 'verified' },
    });
    await books().submitStudentIdVerification({
      userId: id,
      schoolId: 'HK-PGHKU',
      studentNumber: 'PG-0001',
      contentType: 'image/png',
      image: PNG,
    });
    const { school: view } = await (
      await call('GET', '/me/overview', undefined, cookie)
    ).json<{
      school: {
        declared: { regionCode: string; schoolId: string }[];
        verifications: { method: string; verifiedAt: number; expiresAt: number; active: boolean; live: boolean; schoolId: string }[];
        studentIdRequests: { status: string; regionCode: string }[];
        schools: Record<string, { name: string; translations: Record<string, { name: string }> }>;
      };
    }>();
    expect(view.declared.map((d) => d.schoolId).sort()).toEqual(['HK-PGHKU', 'TW-PGNTU']);
    expect(view.verifications).toMatchObject([{ method: 'email', schoolId: 'TW-PGNTU', active: true, live: true }]);
    expect(view.verifications[0]?.verifiedAt).toBeGreaterThan(0);
    expect(view.verifications[0]?.expiresAt).toBeGreaterThan(view.verifications[0]?.verifiedAt ?? 0);
    expect(view.studentIdRequests).toMatchObject([{ status: 'pending', regionCode: 'HK' }]);
    expect(view.schools['TW-PGNTU']?.translations['zh-TW']).toEqual({ name: '頁面大學' });
    expect(Object.keys(view.schools).sort()).toEqual(['HK-PGHKU', 'TW-PGNTU']);
    // someone else's session shows nothing of this
    const other = await seedUser({ email: 'pg-other@example.com', password: 'right-password' });
    const otherCookie = await login('pg-other@example.com', 'right-password');
    const { school: otherView } = await (await call('GET', '/me/overview', undefined, otherCookie)).json<{ school: unknown }>();
    expect(otherView).toMatchObject({ userId: other, declared: [], verifications: [] });
  });
});

describe('POST /school/email/confirm', () => {
  it('returns the school with its translated names, also for a spent link', async () => {
    const mails = captureMail();
    const id = await seedUser({ email: 'pg-conf@example.com', password: 'right-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    await books().startSchoolEmailVerification({ userId: id, eduEmail: 'pg-conf@pg-ntu.edu.tw' });
    const link = linkParams(mails[0]);
    const first = await call('POST', '/school/email/confirm', link);
    expect(await first.json()).toMatchObject({
      status: 'verified',
      schoolId: 'TW-PGNTU',
      school: { id: 'TW-PGNTU', name: 'Pages University', translations: { 'zh-TW': { name: '頁面大學' } } },
    });
    const again = await call('POST', '/school/email/confirm', link);
    expect(await again.json()).toMatchObject({ status: 'already', school: { id: 'TW-PGNTU', name: 'Pages University' } });
  });
});
