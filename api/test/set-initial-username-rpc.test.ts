import { describe, expect, it } from 'vitest';
import { books, cou, data, seedUser } from './helpers';
import { d1 } from './pg';

const username = async (id: string) =>
  (await d1.prepare('SELECT username FROM users WHERE id = ?').bind(id).first<{ username: string | null }>())?.username ?? null;

describe('setInitialUsername over RPC', () => {
  it('sets the first username (normalised), answers the new profileVersion and audits the calling product', async () => {
    const id = await seedUser({ email: 'initname1@example.com' });
    const out = data(await cou().setInitialUsername({ userId: id, username: ' @First_Name ' }));
    expect(out.username).toBe('first_name');
    expect(await username(id)).toBe('first_name');
    const row = await d1.prepare('SELECT updated_at FROM users WHERE id = ?').bind(id).first<{ updated_at: number }>();
    expect(out.profileVersion).toBe(row?.updated_at);
    const seen = data(await books().getStanding({ userId: id }));
    expect(seen.user).toMatchObject({ username: 'first_name' });
    const audit = await d1
      .prepare("SELECT actor_kind, client_id FROM audit_events WHERE action = 'account.username_changed' AND actor_id = ?")
      .bind(id)
      .first<{ actor_kind: string; client_id: string }>();
    expect(audit).toEqual({ actor_kind: 'client', client_id: 'unicou' });
  });

  it('only the first one: an account that has a username keeps it (changing stays in the account centre)', async () => {
    const id = await seedUser({ email: 'initname2@example.com' });
    data(await cou().setInitialUsername({ userId: id, username: 'keep_me' }));
    expect(await cou().setInitialUsername({ userId: id, username: 'other_name' })).toMatchObject({ ok: false, code: 'common.errConflict' });
    expect(await username(id)).toBe('keep_me');
  });

  it('refuses a bad shape, a reserved name, a taken one, an unknown user and a deleted one, and writes nothing', async () => {
    const id = await seedUser({ email: 'initname3@example.com' });
    const other = await seedUser({ email: 'initname4@example.com' });
    data(await cou().setInitialUsername({ userId: other, username: 'taken_one' }));
    for (const bad of ['ab', 'has space', 'UPPER-dash', 'x'.repeat(21), '']) {
      expect(await cou().setInitialUsername({ userId: id, username: bad })).toMatchObject({ ok: false, code: 'common.errValidation' });
    }
    expect(await cou().setInitialUsername({ userId: id })).toMatchObject({ ok: false, code: 'common.errValidation' });
    expect(await cou().setInitialUsername({ userId: id, username: 'admin' })).toMatchObject({
      ok: false,
      code: 'users.errUsernameReserved',
    });
    expect(await cou().setInitialUsername({ userId: id, username: 'taken_one' })).toMatchObject({
      ok: false,
      code: 'users.errUsernameTaken',
    });
    expect(await cou().setInitialUsername({ userId: 'nobody', username: 'whoever' })).toMatchObject({
      ok: false,
      code: 'common.errNotFound',
    });
    await d1.prepare('UPDATE users SET deleted_at = 5 WHERE id = ?').bind(id).run();
    expect(await cou().setInitialUsername({ userId: id, username: 'late_name' })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    expect(await username(id)).toBeNull();
  });
});
