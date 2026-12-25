/** RPC `createInvites`: a roster in one call, each person exactly as `createInvite` would treat them. */
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { withDb } from '../src/db';
import { DAY } from '../src/lib/time';
import { createInvites } from '../src/services/invites';
import { cou, data, seedUser } from './helpers';
import { d1 } from './pg';

const address = (name: string) => `${name}-${crypto.randomUUID()}@example.edu`;
const userOf = (id: string) =>
  d1
    .prepare('SELECT email, display_name, locale, invite_expires_at, activated_at, updated_at FROM users WHERE id = ?')
    .bind(id)
    .first<{ email: string; display_name: string; locale: string; invite_expires_at: number | null; updated_at: number }>();
const knows = async (id: string) =>
  (await d1.prepare("SELECT 1 AS x FROM user_products WHERE user_id = ? AND client_id = 'unicou'").bind(id).first()) !== null;

describe('createInvites', () => {
  it('answers in the order given: new, pending and real accounts, and an address named twice', async () => {
    const at = Date.now() + 60 * DAY;
    const later = Date.now() + 120 * DAY;
    const [fresh, pending, longer, real] = [address('new'), address('pending'), address('longer'), address('real')];
    const old = data(await cou().createInvite({ email: pending, displayName: 'First Name', locale: 'en' }));
    const kept = data(await cou().createInvite({ email: longer, expiresAt: later }));
    const realId = await seedUser({ email: real, password: 'right-password' });

    const r = data(
      await cou().createInvites({
        invites: [
          { email: real, displayName: 'Not Used' },
          { email: ` ${fresh.toUpperCase()} `, displayName: '  New Person ' },
          { email: pending, displayName: 'Other Name' },
          { email: fresh, displayName: 'Second Name' },
          { email: longer },
        ],
        expiresAt: at,
        locale: 'zh-TW',
      }),
    );
    const made = r[1]?.userId ?? '';
    expect(r).toEqual([
      { userId: realId, created: false, activated: true, expiresAt: null },
      { userId: made, created: true, activated: false, expiresAt: at },
      { userId: old.userId, created: false, activated: false, expiresAt: at },
      { userId: made, created: true, activated: false, expiresAt: at },
      { userId: kept.userId, created: false, activated: false, expiresAt: later },
    ]);
    expect(await userOf(made)).toMatchObject({ email: fresh, display_name: 'New Person', locale: 'zh-TW', invite_expires_at: at });
    expect(await userOf(old.userId)).toMatchObject({ display_name: 'First Name', locale: 'zh-TW', invite_expires_at: at });
    expect(await userOf(realId)).toMatchObject({ display_name: real.split('@')[0], invite_expires_at: null, updated_at: 1 });
    for (const x of r) expect(await knows(x.userId)).toBe(true);
  });

  it('without a date or a name: 14 days, the address before the @; a deleted account does not hold its address', async () => {
    const email = address('plain');
    const gone = await seedUser({ email });
    await d1.prepare('UPDATE users SET deleted_at = 1 WHERE id = ?').bind(gone).run();
    const [r] = data(await cou().createInvites({ invites: [{ email }] }));
    expect(r).toMatchObject({ created: true, activated: false });
    expect(r?.userId).not.toBe(gone);
    expect(r?.expiresAt).toBeGreaterThan(Date.now() + 13 * DAY);
    expect(r?.expiresAt).toBeLessThanOrEqual(Date.now() + 14 * DAY);
    expect((await userOf(r?.userId ?? ''))?.display_name).toBe(email.split('@')[0]?.slice(0, 50));
    expect(await knows(gone)).toBe(false);
  });

  it('refuses more than 200 people and a date that is not in the future, and creates nothing', async () => {
    const email = address('refused');
    const many = Array.from({ length: 201 }, (_, i) => ({ email: `${i}-${email}` }));
    expect(await cou().createInvites({ invites: many })).toMatchObject({ ok: false, code: 'common.errValidation' });
    expect(await cou().createInvites({ invites: [{ email }], expiresAt: Date.now() })).toMatchObject({
      ok: false,
      code: 'common.errValidation',
      fields: { expiresAt: 'past' },
    });
    expect(await d1.prepare('SELECT id FROM users WHERE email LIKE ?').bind(`%${email}`).first()).toBeNull();
    expect(data(await cou().createInvites({ invites: [] }))).toEqual([]);
  });

  it('the same class imported several times at once, in different orders: one account each, the same answers', async () => {
    const people = Array.from({ length: 60 }, (_, i) => ({ email: address(`race${i}`) }));
    // Each call on its own connection, as separate requests are.
    const run = (invites: { email: string }[]) =>
      withDb(undefined, () => createInvites(env, { invites, expiresAt: Date.now() + 30 * DAY, clientId: 'unicou' }));
    const runs = await Promise.all([run(people), run([...people].reverse()), run(people), run([...people].reverse())]);
    const ids = runs.map((r, i) => (i % 2 ? [...r].reverse() : r).map((x) => x.userId));
    for (const other of ids) expect(other).toEqual(ids[0]);
    for (const [i] of people.entries()) expect(runs.filter((r, k) => r[k % 2 ? people.length - 1 - i : i]?.created)).toHaveLength(1);
  });
});
