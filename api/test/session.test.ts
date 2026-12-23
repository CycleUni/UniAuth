import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { deleteAccount } from '../src/services/profile';
import { books, cou, seedUser } from './helpers';
import { d1 } from './pg';

describe('checkSession', () => {
  it('reports ok with a fresh profile and the consents still missing', async () => {
    const id = await seedUser({ email: 'ok@example.com', password: 'x' });
    const res = await books().checkSession({ userId: id });
    expect(res).toMatchObject({
      ok: true,
      data: { status: 'ok', tokenVersion: 0, consentsOutdated: true, user: { id, email: 'ok@example.com' } },
    });
  });

  it('distinguishes locked, deleted and unknown accounts, and sees a token version bump', async () => {
    const locked = await seedUser({ email: 'l@example.com', active: false });
    const gone = await seedUser({ email: 'g@example.com' });
    await d1.prepare('UPDATE users SET deleted_at = 5 WHERE id = ?').bind(gone).run();
    const bumped = await seedUser({ email: 'b@example.com' });
    await d1.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').bind(bumped).run();

    expect(await cou().checkSession({ userId: locked })).toMatchObject({ data: { status: 'locked' } });
    expect(await cou().checkSession({ userId: gone })).toMatchObject({ data: { status: 'deleted' } });
    expect(await cou().checkSession({ userId: 'missing' })).toMatchObject({ data: { status: 'not_found' } });
    expect(await cou().checkSession({ userId: bumped })).toMatchObject({ data: { status: 'ok', tokenVersion: 1 } });
  });

  it("says 'account' for a deletion by the person, and nothing when the row does not tell how it was retired", async () => {
    const id = await seedUser({ email: 'self@example.com', password: 'x' });
    const live = await cou().checkSession({ userId: id });
    expect(live.ok && 'deletion' in live.data).toBe(false);
    await deleteAccount(env, { userId: id, sidHash: 'x', authTime: Date.now(), amr: ['pwd'] });
    expect(await cou().checkSession({ userId: id })).toMatchObject({ data: { status: 'deleted', deletion: 'account' } });

    const unknown = await seedUser({ email: 'unknown@example.com' });
    await d1.prepare('UPDATE users SET deleted_at = 5 WHERE id = ?').bind(unknown).run();
    const res = await cou().checkSession({ userId: unknown });
    expect(res).toMatchObject({ data: { status: 'deleted' } });
    expect(res.ok && 'deletion' in res.data).toBe(false);
  });
});

describe('profile lookups', () => {
  it('returns public fields only and omits locked or deleted accounts', async () => {
    const a = await seedUser({ email: 'pa@example.com', username: 'pat.a' });
    const b = await seedUser({ email: 'pb@example.com', active: false });
    const res = await books().getProfiles({ userIds: [a, b, 'nobody'] });
    expect(res).toEqual({ ok: true, data: { [a]: { displayName: 'pa', username: 'pat.a', avatarUrl: null } } });
    expect(JSON.stringify(res)).not.toContain('@');
    expect(await books().getProfiles({ userIds: [] })).toEqual({ ok: true, data: {} });
  });

  it('looks up more ids than one D1 query may bind (100), across slices', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 230; i++) ids.push(await seedUser({ email: `bulk${i}@example.com` }));
    const res = await books().getProfiles({ userIds: [...ids.slice(0, 195), ...ids.slice(0, 5)] });
    expect(res.ok && Object.keys(res.data)).toHaveLength(195);
  });

  it('rejects more than 200 ids', async () => {
    expect(await books().getProfiles({ userIds: Array.from({ length: 201 }, (_, i) => `u${i}`) })).toMatchObject({
      code: 'common.errValidation',
    });
  });

  it('resolves @username case-insensitively', async () => {
    const id = await seedUser({ email: 'u@example.com', username: 'cool.name' });
    expect(await books().resolveUsername({ username: '@Cool.Name' })).toEqual({ ok: true, data: { userId: id } });
    expect(await books().resolveUsername({ username: 'missing' })).toEqual({ ok: true, data: null });
  });
});
