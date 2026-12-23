import { env } from 'cloudflare:workers';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSchool, importSchools, listSchools } from '../src/services/schools';
import { books, call, captureEvents, cou, login, post, seedUser, stubTurnstile } from './helpers';
import { afterEach, beforeEach, vi } from 'vitest';
import { d1 } from './pg';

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
    await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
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

describe('the console: regions and the published list', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());
  const RAW = 'https://raw.githubusercontent.com/CycleUni/SchoolList/refs/heads/main/schools.TW.json';
  const source = (url: string, cookie: string) => call('GET', `/admin/schools/source?url=${encodeURIComponent(url)}`, undefined, cookie);
  const signIn = async (email: string, platform: boolean) => {
    const id = await seedUser({ email, password: 'right-password' });
    if (platform) await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
    return login(email, 'right-password');
  };
  const addressOf = (input: RequestInfo | URL): string =>
    input instanceof Request ? input.url : input instanceof URL ? input.href : input;
  const answer = (res: () => Response) => {
    const real = globalThis.fetch;
    return vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = addressOf(input);
      return url.startsWith('https://raw.githubusercontent.com/') ? Promise.resolve(res()) : real(input, init);
    });
  };

  it('lists each region with its cities and the languages of its school names', async () => {
    const admin = await signIn('regions@example.com', true);
    const res = await call('GET', '/admin/regions', undefined, admin);
    const { regions } = await res.json<{ regions: { code: string; languages: string[]; cities: { code: string }[] }[] }>();
    expect(regions.map((r) => [r.code, r.languages])).toEqual([
      ['TW', ['zh-TW']],
      ['HK', ['zh-HK']],
    ]);
    expect(regions[0]?.cities.map((c) => c.code)).toContain('TPE');
    const plain = await signIn('regions-plain@example.com', false);
    expect((await call('GET', '/admin/regions', undefined, plain)).status).toBe(403);
    expect((await source(RAW, plain)).status).toBe(403);
  });

  it("fetches a list of CycleUni's on GitHub, and no other address", async () => {
    const admin = await signIn('source@example.com', true);
    const fetched = answer(() => Response.json({ items: [ntu] }));
    expect(await (await source(RAW, admin)).json()).toEqual({ items: [ntu] });
    const calls = () => fetched.mock.calls.filter(([u]) => addressOf(u).includes('github')).length;
    expect(calls()).toBe(1);
    expect(fetched.mock.calls.find(([u]) => addressOf(u) === RAW)?.[1]).toMatchObject({ redirect: 'manual' });
    for (const bad of [
      '',
      'not a url',
      RAW.replace('https:', 'http:'),
      'https://raw.githubusercontent.com/Someone/SchoolList/main/schools.TW.json',
      'https://raw.githubusercontent.com/CycleUni/../Someone/x.json',
      'https://raw.githubusercontent.com/CycleUni/%2e%2e/Someone/x.json',
      'https://raw.githubusercontent.com@evil.example/CycleUni/x.json',
      'https://raw.githubusercontent.com.evil.example/CycleUni/x.json',
      'https://raw.githubusercontent.com:8443/CycleUni/x.json',
      'http://127.0.0.1/CycleUni/x.json',
    ])
      expect([bad, (await source(bad, admin)).status]).toEqual([bad, 400]);
    expect(calls()).toBe(1);
  });

  it('says it is unavailable when the answer is no list', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const admin = await signIn('source-bad@example.com', true);
    for (const res of [
      () => new Response('404: Not Found', { status: 404 }),
      () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }),
      () => new Response('<html>'),
      () => Response.json({ schools: [] }),
      () => new Response('[]', { headers: { 'Content-Length': '9000000' } }),
    ]) {
      const spy = answer(res);
      expect((await source(RAW, admin)).status).toBe(503);
      spy.mockRestore();
    }
  });
});

describe('single-school edit over HTTP', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  const one = { name: 'One University', email_domain: 'one.edu.tw', region: 'TW', code: 'ONE', city: 'TPE' };
  const two = { name: 'Two University', email_domain: 'two.edu.tw', region: 'TW', code: 'TWO' };
  let seeded = false;
  const adminCookie = async () => {
    if (!seeded) {
      const id = await seedUser({ email: 'one@example.com', password: 'right-password' });
      await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
      seeded = true;
    }
    return login('one@example.com', 'right-password');
  };
  const audits = async (action: string) =>
    (
      await d1
        .prepare('SELECT target_id, detail_json FROM audit_events WHERE action = ?')
        .bind(action)
        .all<{ target_id: string; detail_json: string }>()
    ).results;

  it('creates, edits and closes one school, bumping the version, publishing the event and writing an audit row each time', async () => {
    const admin = await adminCookie();
    const events = captureEvents();
    const created = await post('/admin/schools', one, admin);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ school: { id: 'TW-ONE', isActive: true } });
    const v1 = (await listSchools(env, {})).version;

    const edited = await call('PUT', '/admin/schools/TW-ONE', { name: 'One renamed', google_domains: ['one.edu.tw'] }, admin);
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({
      school: { name: 'One renamed', emailDomain: 'one.edu.tw' },
      changes: ['name', 'googleDomains'],
    });
    expect((await listSchools(env, {})).version).toBe(v1 + 1);

    const closed = await call('PUT', '/admin/schools/TW-ONE', { is_active: false }, admin);
    expect(await closed.json()).toMatchObject({ school: { isActive: false }, changes: ['isActive'] });
    const changed = await listSchools(env, { since: v1 });
    expect(changed.schools.map((s) => [s.id, s.isActive])).toEqual([['TW-ONE', false]]);
    expect(events.books.filter((e) => e.type === 'school.changed')).toHaveLength(3);

    // nothing changed: no version bump, no audit row
    const before = (await listSchools(env, {})).version;
    expect((await call('PUT', '/admin/schools/TW-ONE', { is_active: false }, admin)).status).toBe(200);
    expect((await listSchools(env, {})).version).toBe(before);
    expect(await audits('admin.school_create')).toMatchObject([{ target_id: 'TW-ONE' }]);
    expect((await audits('admin.school_edit')).map((a) => a.target_id)).toEqual(['TW-ONE', 'TW-ONE']);
  });

  it('refuses what the import refuses, and what makes the id', async () => {
    const admin = await adminCookie();
    await post('/admin/schools', one, admin);
    await post('/admin/schools', two, admin);
    expect((await post('/admin/schools', { ...one, code: 'ONE2' }, admin)).status).toBe(422); // main domain already a school
    expect((await post('/admin/schools', { name: 'x', email_domain: 'q.edu.tw', region: 'ZZ' }, admin)).status).toBe(422);
    expect((await call('PUT', '/admin/schools/TW-ONE', { email_domains: ['two.edu.tw'] }, admin)).status).toBe(422); // domain of another school
    expect((await call('PUT', '/admin/schools/TW-ONE', { region: 'HK' }, admin)).status).toBe(400);
    expect((await call('PUT', '/admin/schools/TW-NOPE', { name: 'x' }, admin)).status).toBe(404);
    expect((await getSchool(env, 'TW-ONE'))?.emailDomains).toEqual([]);
  });

  it('needs schools.write', async () => {
    await seedUser({ email: 'plain2@example.com', password: 'right-password' });
    const plain = await login('plain2@example.com', 'right-password');
    expect((await post('/admin/schools', one, plain)).status).toBe(403);
    expect((await call('PUT', '/admin/schools/TW-ONE', { name: 'x' }, plain)).status).toBe(403);
    expect((await post('/admin/schools', one)).status).toBe(401);
  });
});
