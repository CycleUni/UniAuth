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
      base({ id: 'ub-5', email: 'pending@example.com', is_active: 0 }),
      base({ id: 'ub-6', email: 'banned@example.com', is_banned: 1, password_hash: hash }),
      base({ id: 'ub-7', email: 'merged+ub-7@invalid.unibooks', is_active: 0 }),
    ];
    const plan = buildImport(rows, { now: 1_800_000_000_000 });
    expect(plan).toMatchObject({
      users: 6,
      deleted: 1,
      googleIdentities: 1,
      passkeyOwners: ['ub-2'],
      pending: 1,
      productDisabled: ['ub-4'],
      bannedConverted: ['ub-6'],
      skipped: [{ id: 'ub-7', reason: 'retired by an account merge' }],
      errors: [],
    });
    for (const s of plan.statements) await env.UNIAUTH_DB.prepare(s).run();

    const signIn = await books().signInWithPassword({ email: 'mig.one@example.com', password: 'old-password-1', turnstileToken: 'ok' });
    expect(signIn).toMatchObject({ ok: true, data: { user: { id: 'ub-1', emailVerified: true } } });
    // A product-level switch-off is not a platform lock: UniAuth lets the account in, UniBooks denies it locally.
    expect(await books().signInWithPassword({ email: 'off@example.com', password: 'old-password-1', turnstileToken: 'ok' })).toMatchObject({
      ok: true,
      data: { user: { id: 'ub-4' } },
    });
    // A local ban is now a platform ban sanction: the account is switched off.
    expect(
      await env.UNIAUTH_DB.prepare('SELECT is_active FROM users WHERE id IN (?, ?) ORDER BY id').bind('ub-4', 'ub-6').all(),
    ).toMatchObject({
      results: [{ is_active: 1 }, { is_active: 0 }],
    });
    expect(
      await env.UNIAUTH_DB.prepare('SELECT is_active, email_verified_at, activated_at FROM users WHERE id = ?').bind('ub-5').first(),
    ).toEqual({ is_active: 1, email_verified_at: null, activated_at: null });
    expect(await env.UNIAUTH_DB.prepare('SELECT id FROM users WHERE id = ?').bind('ub-7').first()).toBeNull();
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
    ).toBe(6);
  });

  it('converts a local ban into a permanent ban sanction, switches the account off, and is idempotent', async () => {
    const hash = await hashPassword('old-password-1');
    const SECRET = 'told a moderator her address 12 Secret Rd';
    const rows: UniBooksUser[] = [
      base({ id: 'bn-1', email: 'bn1@example.com', is_banned: 1, password_hash: hash, ban_reason: SECRET }),
      base({ id: 'bn-2', email: 'bn2@example.com' }),
      base({ id: 'bn-3', email: 'bn3@example.com', is_banned: 1, deleted_at: '2026-02-01T00:00:00.000Z' }),
    ];
    const plan = buildImport(rows, { now: 1_800_000_000_000 });
    expect(plan.bannedConverted).toEqual(['bn-1']);
    expect(plan.statements.join('\n')).not.toContain(SECRET);
    for (const s of plan.statements) await env.UNIAUTH_DB.prepare(s).run();
    const sanctionSql = plan.statements.filter((s) => s.includes('bn-1') && !s.startsWith('INSERT INTO user'));
    expect(sanctionSql).toHaveLength(2);
    const sanctions = () => env.UNIAUTH_DB.prepare("SELECT * FROM account_sanctions WHERE user_id LIKE 'bn-%'").all();
    const user = () =>
      env.UNIAUTH_DB.prepare('SELECT is_active, lock_reason, token_version, standing_version, updated_at FROM users WHERE id = ?');
    const note = ((await sanctions()).results[0] as { public_note: string }).public_note;
    expect(note).toMatch(/banned in UniBooks/);
    expect(note).not.toContain('Secret');
    expect((await sanctions()).results).toEqual([
      {
        id: 'import-ban-bn-1',
        user_id: 'bn-1',
        kind: 'ban',
        reason_code: 'other',
        reviewed_at: null,
        public_note: note,
        internal_note: 'imported from UniBooks local ban',
        appeal_url: null,
        starts_at: 1_800_000_000_000,
        expires_at: null,
        created_by: 'migration',
        lifted_at: null,
        lifted_by: null,
        lift_reason: null,
        created_at: 1_800_000_000_000,
      },
    ]);
    const after = await user().bind('bn-1').first();
    expect(after).toMatchObject({ is_active: 0, lock_reason: 'other', token_version: 1, standing_version: 2 });
    expect(await user().bind('bn-2').first()).toMatchObject({ is_active: 1, lock_reason: null, token_version: 0, standing_version: 0 });
    // the sanction is what the sign-in sees
    expect(await books().signInWithPassword({ email: 'bn1@example.com', password: 'old-password-1', turnstileToken: 'ok' })).toMatchObject({
      ok: false,
    });
    // re-running the sanction statements changes nothing and adds nothing
    for (const s of sanctionSql) await env.UNIAUTH_DB.prepare(s).run();
    expect((await sanctions()).results).toHaveLength(1);
    expect(await user().bind('bn-1').first()).toEqual(after);
    // a ban staff lifted is not re-applied by a re-run
    await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare("UPDATE account_sanctions SET lifted_at = 1800000001000 WHERE id = 'import-ban-bn-1'"),
      env.UNIAUTH_DB.prepare("UPDATE users SET is_active = 1 WHERE id = 'bn-1'"),
    ]);
    for (const s of sanctionSql) await env.UNIAUTH_DB.prepare(s).run();
    expect((await user().bind('bn-1').first())?.is_active).toBe(1);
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
