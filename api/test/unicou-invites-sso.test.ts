import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { DAY } from '../src/lib/time';
import { INVITE_MAX } from '../src/services/invites';
import { importSchools } from '../src/services/schools';
import { books, cou, data, seedUser } from './helpers';

const expiryOf = async (id: string) =>
  (await env.UNIAUTH_DB.prepare('SELECT invite_expires_at AS at FROM users WHERE id = ?').bind(id).first<{ at: number | null }>())?.at ??
  null;

const invite = async (email: string, expiresAt?: number) =>
  data(await cou().createInvite({ email, ...(expiresAt === undefined ? {} : { expiresAt }) }));

describe('createInvite with a date (UniCou keeps invitations for a term)', () => {
  it('stores the date the product asks for and answers it', async () => {
    const at = Date.now() + 90 * DAY;
    const r = await invite(`term-${crypto.randomUUID()}@example.edu`, at);
    expect(r).toMatchObject({ created: true, activated: false, expiresAt: at });
    expect(await expiryOf(r.userId)).toBe(at);
  });

  it('caps the date, never shortens a later one, and keeps 14 days without one', async () => {
    const email = `cap-${crypto.randomUUID()}@example.edu`;
    const plain = await invite(email);
    expect(plain.expiresAt).toBeGreaterThan(Date.now() + 13 * DAY);
    expect(plain.expiresAt).toBeLessThanOrEqual(Date.now() + 14 * DAY);
    const capped = await invite(email, Date.now() + 400 * DAY);
    expect(capped.expiresAt).toBeLessThanOrEqual(Date.now() + INVITE_MAX);
    expect(capped.expiresAt).toBeGreaterThan(Date.now() + INVITE_MAX - DAY);
    const again = await invite(email, Date.now() + 30 * DAY);
    expect(again.expiresAt).toBe(capped.expiresAt);
    expect(await expiryOf(plain.userId)).toBe(capped.expiresAt);
  });

  it('refuses a date that is not in the future, and creates nothing', async () => {
    const email = `past-${crypto.randomUUID()}@example.edu`;
    for (const expiresAt of [Date.now() - DAY, Date.now()]) {
      expect(await cou().createInvite({ email, expiresAt })).toMatchObject({
        ok: false,
        code: 'common.errValidation',
        fields: { expiresAt: 'past' },
      });
    }
    expect(await env.UNIAUTH_DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()).toBeNull();
  });

  it('answers no date for an address that already has a real account', async () => {
    const email = `real-${crypto.randomUUID()}@example.edu`;
    const id = await seedUser({ email, password: 'right-password' });
    expect(await invite(email, Date.now() + 90 * DAY)).toEqual({ userId: id, created: false, activated: true, expiresAt: null });
  });
});

describe('extendInvites', () => {
  it('extends pending invites of this product and lists who has activated; others are left out', async () => {
    const pending = await invite(`p-${crypto.randomUUID()}@example.edu`);
    const claimed = await invite(`c-${crypto.randomUUID()}@example.edu`);
    await env.UNIAUTH_DB.prepare('UPDATE users SET activated_at = 1, email_verified_at = 1, invite_expires_at = NULL WHERE id = ?')
      .bind(claimed.userId)
      .run();
    const elsewhere = data(await books().createInvite({ email: `b-${crypto.randomUUID()}@example.edu` }));
    const gone = await invite(`g-${crypto.randomUUID()}@example.edu`);
    await env.UNIAUTH_DB.prepare('UPDATE users SET deleted_at = 1 WHERE id = ?').bind(gone.userId).run();

    const at = Date.now() + 90 * DAY;
    const r = data(
      await cou().extendInvites({ userIds: [pending.userId, claimed.userId, elsewhere.userId, gone.userId, 'no-such-id'], expiresAt: at }),
    );
    expect(r).toEqual({ invites: [{ userId: pending.userId, expiresAt: at }], activated: [claimed.userId] });
    expect(await expiryOf(pending.userId)).toBe(at);
    expect(await expiryOf(elsewhere.userId)).not.toBe(at);
  });

  it('never shortens, and with a date already past extends nothing but still lists who has activated', async () => {
    const later = Date.now() + 120 * DAY;
    const pending = await invite(`l-${crypto.randomUUID()}@example.edu`, later);
    const claimed = await invite(`a-${crypto.randomUUID()}@example.edu`);
    await env.UNIAUTH_DB.prepare('UPDATE users SET activated_at = 1 WHERE id = ?').bind(claimed.userId).run();

    const shorter = data(await cou().extendInvites({ userIds: [pending.userId], expiresAt: Date.now() + 30 * DAY }));
    expect(shorter.invites).toEqual([{ userId: pending.userId, expiresAt: later }]);

    const past = data(await cou().extendInvites({ userIds: [pending.userId, claimed.userId], expiresAt: Date.now() - DAY }));
    expect(past).toEqual({ invites: [{ userId: pending.userId, expiresAt: later }], activated: [claimed.userId] });
    expect(await expiryOf(pending.userId)).toBe(later);
  });

  it('takes at most 500 ids', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `id-${i}`);
    expect(await cou().extendInvites({ userIds: ids, expiresAt: Date.now() + DAY })).toMatchObject({
      ok: false,
      code: 'common.errValidation',
    });
  });
});

describe('listSsoSchools', () => {
  it('lists the schools whose school sign-in is on, with their button label', async () => {
    await importSchools(
      env,
      [
        { name: 'On University', email_domain: 'onu.edu.tw', region: 'TW', code: 'ONU' },
        { name: 'Off University', email_domain: 'offu.edu.tw', region: 'TW', code: 'OFFU' },
      ],
      true,
    );
    const add = env.UNIAUTH_DB.prepare(
      "INSERT INTO school_sso (school_id, enabled, button_label, authorization_endpoint, token_endpoint, client_id, updated_at) VALUES (?, ?, ?, 'https://i/a', 'https://i/t', 'c', 1)",
    );
    await env.UNIAUTH_DB.batch([add.bind('TW-ONU', 1, 'ONU login'), add.bind('TW-OFFU', 0, null)]);
    const list = data(await cou().listSsoSchools());
    expect(list).toContainEqual({ id: 'TW-ONU', buttonLabel: 'ONU login' });
    expect(list.map((s) => s.id)).not.toContain('TW-OFFU');
  });
});
