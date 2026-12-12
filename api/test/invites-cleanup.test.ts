import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { cleanup } from '../src/services/invites';
import { seedUser } from './helpers';

const count = async (table: string, userId: string): Promise<number> =>
  (await env.UNIAUTH_DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).bind(userId).first<{ n: number }>())?.n ?? 0;

describe('cleanup of stale accounts and their sanctions', () => {
  it('deletes an expired invite together with its account_sanctions rows (foreign key), and leaves other people alone', async () => {
    const stale = await seedUser({ email: 'stale-invite@example.com' });
    const kept = await seedUser({ email: 'kept-invite@example.com' });
    // An invite that ran out long ago, locked and with an ended suspension on record.
    await env.UNIAUTH_DB.prepare('UPDATE users SET invite_expires_at = 1, is_active = 0 WHERE id = ?').bind(stale).run();
    const insert = env.UNIAUTH_DB.prepare(
      `INSERT INTO account_sanctions (id, user_id, kind, reason_code, public_note, starts_at, expires_at, lifted_at, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1)`,
    );
    await env.UNIAUTH_DB.batch([
      insert.bind('stale-lock', stale, 'security_lock', 'security', null, null, null),
      insert.bind('stale-susp', stale, 'suspension', 'spam', 'x', 5, 5),
      insert.bind('kept-ban', kept, 'ban', 'tos', 'x', null, null),
    ]);
    await env.UNIAUTH_DB.prepare('UPDATE users SET activated_at = 1 WHERE id = ?').bind(kept).run();
    expect(await count('account_sanctions', stale)).toBe(2);

    const { invites } = await cleanup(env);
    expect(invites).toBeGreaterThanOrEqual(1);
    expect(await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM users WHERE id = ?').bind(stale).first()).toBeNull();
    expect(await count('account_sanctions', stale)).toBe(0);
    // The other account is activated, so it is not stale: untouched, sanction included.
    expect(await count('account_sanctions', kept)).toBe(1);
  });

  it('never picks up a deleted account, even one that never signed in or verified (its sanctions stay)', async () => {
    const id = await seedUser({ email: 'deleted-unverified@example.com' });
    await env.UNIAUTH_DB.prepare(
      'UPDATE users SET activated_at = NULL, invite_expires_at = NULL, email_verified_at = NULL, last_login_at = NULL, created_at = 1, deleted_at = 5, is_active = 0 WHERE id = ?',
    )
      .bind(id)
      .run();
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO account_sanctions (id, user_id, kind, reason_code, starts_at, lifted_at, lift_reason, created_at) VALUES ('del-ban', ?, 'ban', 'tos', 1, 5, 'account_deleted', 1)",
    )
      .bind(id)
      .run();
    await cleanup(env);
    expect(await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM users WHERE id = ?').bind(id).first()).not.toBeNull();
    expect(await count('account_sanctions', id)).toBe(1);
  });
});
