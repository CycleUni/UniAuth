import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { books, seedUser, stubTurnstile } from './helpers';

describe('changePassword over RPC', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('checks the current password, sets the new one and ends the UniAuth sessions', async () => {
    const id = await seedUser({ email: 'chpw1@example.com', password: 'old-password-1' });
    const wrong = await books().changePassword({ userId: id, currentPassword: 'nope-nope-nope', newPassword: 'new-password-2' });
    expect(wrong).toMatchObject({ ok: false, code: 'auth.errInvalidCredentials' });
    expect(await books().changePassword({ userId: id, currentPassword: 'old-password-1', newPassword: 'new-password-2' })).toEqual({
      ok: true,
      data: { status: 'changed' },
    });
    expect(
      await books().signInWithPassword({ email: 'chpw1@example.com', password: 'old-password-1', turnstileToken: 'ok' }),
    ).toMatchObject({ ok: false });
    const again = await books().signInWithPassword({ email: 'chpw1@example.com', password: 'new-password-2', turnstileToken: 'ok' });
    expect(again).toMatchObject({ ok: true });
    const audit = await env.UNIAUTH_DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'account.password_changed' AND actor_id = ?",
    )
      .bind(id)
      .first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it('refuses a weak new password, a passwordless account and an unknown user', async () => {
    const id = await seedUser({ email: 'chpw2@example.com', password: 'old-password-1' });
    expect(await books().changePassword({ userId: id, currentPassword: 'old-password-1', newPassword: 'short' })).toMatchObject({
      ok: false,
    });
    const none = await seedUser({ email: 'chpw3@example.com' });
    expect(await books().changePassword({ userId: none, currentPassword: 'x', newPassword: 'new-password-2' })).toMatchObject({
      ok: false,
      code: 'auth.errPasswordNotSet',
    });
    expect(await books().changePassword({ userId: 'missing', currentPassword: 'x', newPassword: 'new-password-2' })).toMatchObject({
      ok: false,
    });
  });
});
