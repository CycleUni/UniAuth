import { env } from 'cloudflare:workers';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { importSchools } from '../src/services/schools';
import { books, cou, login, post, seedUser, stubTurnstile } from './helpers';
import { afterEach, beforeEach, vi } from 'vitest';

const ntu = {
  name: 'National Taiwan University',
  email_domain: 'ntu.edu.tw',
  region: 'TW',
  code: 'NTU',
  city: 'TPE',
  translations: { 'zh-TW': { name: '國立臺灣大學' } },
};
const hku = {
  name: 'The University of Hong Kong',
  email_domain: 'hku.hk',
  region: 'HK',
  code: 'HKU',
  city: 'HKI',
  email_domains: ['connect.hku.hk'],
  student_email_domain: 'connect.hku.hk',
};

describe('school registry import', () => {
  it('previews without writing, then applies, then finds nothing to do', async () => {
    const preview = await importSchools(env, [ntu, hku], false);
    expect(preview).toMatchObject({ applied: false, created: ['TW-NTU', 'HK-HKU'], errors: [] });
    expect((await books().listSchools({})).ok && (await books().listSchools({}))).toMatchObject({ data: { schools: [] } });

    expect(await importSchools(env, [ntu, hku], true)).toMatchObject({ applied: true, created: ['TW-NTU', 'HK-HKU'] });
    const all = await books().listSchools({});
    expect(all.ok && all.data.schools.map((s) => s.id)).toEqual(['HK-HKU', 'TW-NTU']);

    expect(await importSchools(env, [ntu, hku], true)).toMatchObject({
      applied: false,
      created: [],
      modified: [],
      unchanged: ['TW-NTU', 'HK-HKU'],
    });
  });

  it('reports a change, bumps the version, and lets a product ask only for what changed', async () => {
    const before = await books().listSchools({});
    const v0 = before.ok ? before.data.version : -1;
    const report = await importSchools(env, [{ ...ntu, name: 'NTU (renamed)' }], true);
    expect(report.modified).toEqual([{ id: 'TW-NTU', changes: ['name'] }]);
    const after = await cou().listSchools({ since: v0 });
    expect(after).toMatchObject({ ok: true, data: { schools: [{ id: 'TW-NTU', name: 'NTU (renamed)' }] } });
    expect(after.ok && after.data.version).toBeGreaterThan(v0);
  });

  it('keeps stored values for keys the item leaves out, and clears a city only with an explicit null', async () => {
    await importSchools(env, [{ name: 'NTU', email_domain: 'ntu.edu.tw', region: 'TW' }], true);
    expect(await books().getSchool({ id: 'TW-NTU' })).toMatchObject({
      data: { cityCode: 'TPE', translations: { 'zh-TW': { name: '國立臺灣大學' } } },
    });
    await importSchools(env, [{ name: 'NTU', email_domain: 'ntu.edu.tw', region: 'TW', city: null }], true);
    expect(await books().getSchool({ id: 'TW-NTU' })).toMatchObject({ data: { cityCode: null } });
  });

  it('fails the whole batch when one item is invalid, writing nothing', async () => {
    const bad = [
      { name: 'Good', email_domain: 'good.edu.tw', region: 'TW', code: 'GOOD' },
      { name: 'Nowhere', email_domain: 'x.example.org', region: 'ZZ' },
      { name: 'Bad city', email_domain: 'y.edu.tw', region: 'TW', city: 'NOPE' },
      { name: 'Same domain', email_domain: 'other.edu.tw', region: 'TW', code: 'OTH', email_domains: ['ntu.edu.tw'] },
      { name: 'Same code', email_domain: 'z.edu.tw', region: 'TW', code: 'NTU' },
      { name: 'Broken', email_domain: 'not a domain', region: 'TW' },
    ];
    const report = await importSchools(env, bad, true);
    expect(report.applied).toBe(false);
    expect(report.errors.map((e) => [e.index, e.error.split(' ')[0]])).toEqual([
      [1, 'unknown'],
      [2, 'unknown'],
      [3, 'domain'],
      [4, 'short'],
      [5, 'invalid:'],
    ]);
    expect(await books().getSchool({ id: 'TW-GOOD' })).toEqual({ ok: true, data: null });
  });

  it('gives a new school without a code the first label of its domain, numbered on a clash', async () => {
    await importSchools(env, [{ name: 'A', email_domain: 'abc.edu.tw', region: 'TW' }], true);
    await importSchools(env, [{ name: 'B', email_domain: 'abc.com.tw', region: 'TW' }], true);
    const res = await books().listSchools({ regionCode: 'TW' });
    expect(res.ok && res.data.schools.map((s) => s.id)).toEqual(expect.arrayContaining(['TW-ABC', 'TW-ABC-2']));
  });

  it('matches an address to its school by mailbox domain, parent domains included', async () => {
    expect(await books().matchSchoolByEmail({ email: 'Ann@CS.NTU.edu.tw' })).toMatchObject({ data: { id: 'TW-NTU' } });
    expect(await books().matchSchoolByEmail({ email: 'x@connect.hku.hk' })).toMatchObject({ data: { id: 'HK-HKU' } });
    expect(await books().matchSchoolByEmail({ email: 'x@gmail.com' })).toEqual({ ok: true, data: null });
  });

  it('has the reference regions and cities', async () => {
    const regions = await books().listRegions();
    expect(regions.ok && regions.data.map((r) => r.code)).toEqual(['TW', 'HK']);
    const cities = await books().listCities({ regionCode: 'TW' });
    expect(cities.ok && cities.data).toHaveLength(22);
  });

  it('imports the whole SchoolList fixture, then finds it unchanged', async () => {
    const path = '/Users/kenchou2006/Documents/GitHub/CycleUniProject/SchoolList/schools.json';
    let items: unknown[];
    try {
      items = (JSON.parse(readFileSync(path, 'utf8')) as { items: unknown[] }).items;
    } catch {
      return; // the sibling repo is not checked out here
    }
    const report = await importSchools(env, items, true);
    expect(report.errors).toEqual([]);
    expect(report.created.length + report.modified.length + report.unchanged.length).toBe(items.length);
    expect(await importSchools(env, items, true)).toMatchObject({ created: [], modified: [] });
  });
});

describe('admin school import over HTTP', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('is for platform administrators only', async () => {
    await seedUser({ email: 'plain@example.com', password: 'right-password' });
    const plain = await login('plain@example.com', 'right-password');
    expect((await post('/admin/schools/import', { action: 'preview', items: [ntu] }, plain)).status).toBe(403);
    expect((await post('/admin/schools/import', { action: 'preview', items: [ntu] })).status).toBe(401);

    const id = await seedUser({ email: 'admin@example.com', password: 'right-password' });
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
    const admin = await login('admin@example.com', 'right-password');
    const res = await post('/admin/schools/import', { action: 'apply', items: [{ ...ntu, name: 'NTU via admin' }] }, admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ applied: true, modified: [{ id: 'TW-NTU' }] });
    const bad = await post(
      '/admin/schools/import',
      { action: 'apply', items: [{ name: 'x', email_domain: 'q.edu.tw', region: 'ZZ' }] },
      admin,
    );
    expect(bad.status).toBe(422);
  });
});
