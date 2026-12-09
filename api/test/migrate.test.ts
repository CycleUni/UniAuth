import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { hashPassword } from '../src/lib/crypto';
import { buildImport, type UniBooksUser } from '../src/migrate/unibooks';
import { afterEach, beforeEach, vi } from 'vitest';
import { books, stubTurnstile } from './helpers';

const base = (over: Partial<UniBooksUser> & { id: string; email: string }): UniBooksUser => ({
  created_at: '2025-03-01T08:00:00.000Z',
  ...over,
});

describe('UniBooks import', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('turns users into UniAuth rows that keep ids and password hashes, and runs on the real schema', async () => {
    const hash = await hashPassword('old-password-1');
    const rows: UniBooksUser[] = [
      base({
        id: 'ub-1',
        email: 'Mig.One@Example.com',
        name: 'Mig One',
        first_name: 'Mig',
        last_name: 'One',
        password_hash: hash,
        last_login_at: '2026-01-02T00:00:00.000Z',
        site_language: 'zh-TW',
        avatar_url: 'https://assets.unibooks.app/a.png',
      }),
      base({
        id: 'ub-2',
        email: 'mig.two@example.com',
        name: '',
        first_name: 'Two',
        last_name: 'Mig',
        google_id: 'g-sub-2',
        passkey_2fa: 1,
        email_language: 'en',
      }),
      base({ id: 'ub-3', email: 'gone@example.com', deleted_at: '2026-02-01T00:00:00.000Z' }),
      base({ id: 'ub-4', email: 'off@example.com', is_active: 0, password_hash: hash }),
    ];
    const plan = buildImport(rows, { now: 1_800_000_000_000 });
    expect(plan).toMatchObject({ users: 4, deleted: 1, googleIdentities: 1, passkeyOwners: ['ub-2'], errors: [] });
    for (const s of plan.statements) await env.UNIAUTH_DB.prepare(s).run();

    const signIn = await books().signInWithPassword({ email: 'mig.one@example.com', password: 'old-password-1', turnstileToken: 'ok' });
    expect(signIn).toMatchObject({ ok: true, data: { user: { id: 'ub-1', emailVerified: true } } });
    expect(await books().signInWithPassword({ email: 'off@example.com', password: 'old-password-1', turnstileToken: 'ok' })).toMatchObject({
      ok: false,
      code: 'auth.errAccountDisabled',
    });
    const one = await env.UNIAUTH_DB.prepare('SELECT * FROM users WHERE id = ?').bind('ub-1').first();
    expect(one).toMatchObject({
      email: 'mig.one@example.com',
      display_name: 'Mig One',
      given_name: 'Mig',
      family_name: 'One',
      locale: 'zh-TW',
      password_hash: hash,
      passkey_required: 0,
    });
    expect(one?.email_verified_at).toBe(Date.parse('2025-03-01T08:00:00.000Z'));
    const two = await env.UNIAUTH_DB.prepare('SELECT display_name, locale, passkey_required, password_hash FROM users WHERE id = ?')
      .bind('ub-2')
      .first();
    expect(two).toEqual({ display_name: 'Two Mig', locale: 'en', passkey_required: 0, password_hash: null });
    expect(
      await env.UNIAUTH_DB.prepare("SELECT user_id FROM user_identities WHERE provider = 'google' AND subject = 'g-sub-2'").first(),
    ).toEqual({ user_id: 'ub-2' });
    expect(
      await env.UNIAUTH_DB.prepare('SELECT deleted_at IS NOT NULL AS d, is_active FROM users WHERE id = ?').bind('ub-3').first(),
    ).toEqual({ d: 1, is_active: 0 });
    expect(
      (
        await env.UNIAUTH_DB.prepare("SELECT COUNT(*) AS n FROM user_products WHERE client_id = 'unibooks' AND user_id LIKE 'ub-%'").first<{
          n: number;
        }>()
      )?.n,
    ).toBe(4);
  });

  it('reports bad rows instead of guessing, and escapes quotes', () => {
    const plan = buildImport([
      base({ id: 'x-1', email: 'dupe@example.com' }),
      base({ id: 'x-2', email: 'DUPE@example.com' }),
      base({ id: 'x-3', email: 'not-an-email' }),
      base({ id: 'x-1', email: 'again@example.com' }),
      base({ id: 'x-5', email: "o'brien@example.com", name: "Pat O'Brien" }),
    ]);
    expect(plan.errors).toHaveLength(3);
    expect(plan.users).toBe(2);
    expect(plan.statements.join('\n')).toContain("o''brien@example.com");
    expect(plan.statements.join('\n')).toContain("Pat O''Brien");
  });
});
