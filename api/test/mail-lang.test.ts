import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CATALOGS, pickMailLang, resolveMailLang, t } from '../src/mail/locales';
import { MAIL_LANGS } from '../src/mail/types';
import { books, captureMail, post, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const placeholders = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join(',');

describe('mail catalogs', () => {
  it('have identical key sets and placeholders in every language', () => {
    const keys = Object.keys(CATALOGS.en).sort();
    expect(Object.keys(CATALOGS).sort()).toEqual([...MAIL_LANGS].sort());
    for (const lang of MAIL_LANGS) {
      expect(Object.keys(CATALOGS[lang]).sort(), lang).toEqual(keys);
      for (const k of keys) {
        expect(CATALOGS[lang][k], `${lang} ${k}`).toBeTruthy();
        expect(placeholders(CATALOGS[lang][k] ?? ''), `${lang} ${k}`).toBe(placeholders(CATALOGS.en[k] ?? ''));
      }
    }
  });

  it('does not fall back to another language for a missing key', () => {
    expect(t('zh-HK', 'no.such.key')).toBe('no.such.key');
  });

  it('uses Hong Kong wording in zh-HK', () => {
    expect(t('zh-HK', 'verifyEmail.subject')).toContain('電郵');
    expect(t('zh-HK', 'mail.footer.privacy')).toBe('私隱聲明');
    expect(t('zh-HK', 'passkeyAdded.subject')).toContain('帳戶');
  });
});

describe('pickMailLang', () => {
  it.each([
    ['zh-HK', 'zh-HK'],
    ['zh-MO', 'zh-HK'],
    ['zh-Hant-HK', 'zh-HK'],
    ['ZH_hk', 'zh-HK'],
    ['zh-hk,zh;q=0.9,en;q=0.8', 'zh-HK'],
    ['zh-TW', 'zh-TW'],
    ['zh', 'zh-TW'],
    ['zh-Hant-TW', 'zh-TW'],
    ['zh-CN', 'zh-TW'],
    ['en', 'en'],
    ['en-US,zh-HK;q=0.8', 'en'],
    ['fr', 'en'],
    ['zhx', 'en'],
    ['', 'en'],
    ['  ', 'en'],
    [null, 'en'],
    [undefined, 'en'],
    ['*', 'en'],
  ])('%j -> %s', (raw, lang) => {
    expect(pickMailLang(raw)).toBe(lang);
  });

  it('resolves explicit, then stored, then Accept-Language, then en', () => {
    expect(resolveMailLang({ locale: 'zh-HK', acceptLanguage: 'en' }, 'zh-TW')).toBe('zh-HK');
    expect(resolveMailLang({ acceptLanguage: 'zh-HK' }, 'en')).toBe('en');
    expect(resolveMailLang({ acceptLanguage: 'zh-HK' }, null)).toBe('zh-HK');
    expect(resolveMailLang({ locale: '', acceptLanguage: '' }, undefined)).toBe('en');
    expect(resolveMailLang(undefined)).toBe('en');
  });
});

describe('language precedence on the senders', () => {
  let mail: ReturnType<typeof captureMail>;
  beforeEach(() => {
    stubTurnstile();
    mail = captureMail();
  });
  afterEach(() => vi.restoreAllMocks());

  const setLocale = (id: string, locale: string) => d1.prepare('UPDATE users SET locale = ? WHERE id = ?').bind(locale, id).run();

  it('stores zh-HK as a locale', async () => {
    const id = await seedUser({ email: 'hk-store@example.com' });
    await setLocale(id, 'zh-HK');
    expect((await d1.prepare('SELECT locale FROM users WHERE id = ?').bind(id).first<{ locale: string }>())?.locale).toBe('zh-HK');
    await expect(setLocale(id, 'fr')).rejects.toThrow();
  });

  it('register: explicit locale, else Accept-Language, else en; the new account keeps it', async () => {
    const reg = (email: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      post('/auth/register', { email, password: 'long-enough-pw', display_name: 'N', turnstile: 'ok', ...body }, undefined, headers);
    await reg('r1@example.com', { locale: 'zh-HK' }, { 'Accept-Language': 'en' });
    await reg('r2@example.com', {}, { 'Accept-Language': 'zh-TW,en;q=0.5' });
    await reg('r3@example.com', {});
    expect(mail.map((m) => m.lang)).toEqual(['zh-HK', 'zh-TW', 'en']);
    const stored = await d1.prepare("SELECT locale FROM users WHERE email = 'r1@example.com'").first<{ locale: string }>();
    expect(stored?.locale).toBe('zh-HK');
    const rpc = await books().register({
      email: 'r4@example.com',
      password: 'long-enough-pw',
      displayName: 'N',
      turnstileToken: 'ok',
      locale: 'zh-HK',
    });
    expect(rpc).toMatchObject({ ok: true });
    expect(mail.at(-1)?.lang).toBe('zh-HK');
  });

  it('register: an existing confirmed account is told in its stored language unless the request names one', async () => {
    const id = await seedUser({ email: 'exists@example.com', password: 'original-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1, locale = ? WHERE id = ?').bind('zh-HK', id).run();
    const reg = (body: Record<string, unknown>) =>
      post(
        '/auth/register',
        { email: 'exists@example.com', password: 'long-enough-pw', display_name: 'N', turnstile: 'ok', ...body },
        undefined,
        {
          'Accept-Language': 'en',
        },
      );
    await reg({});
    await env.UNIAUTH_KV.delete('notice-exists:exists@example.com'); // one notice per recipient per day: start the next one afresh
    await reg({ locale: 'zh-TW' });
    expect(mail.map((m) => [m.type, m.lang])).toEqual([
      ['account_exists', 'zh-HK'],
      ['account_exists', 'zh-TW'],
    ]);
  });

  it('forgot: explicit locale > stored locale > Accept-Language > en', async () => {
    const id = await seedUser({ email: 'forgot-lang@example.com', password: 'old-password-1' });
    const forgot = (body: Record<string, unknown>, al?: string) =>
      post(
        '/auth/password/forgot',
        { email: 'forgot-lang@example.com', turnstile: 'ok', ...body },
        undefined,
        al ? { 'Accept-Language': al } : {},
      );
    await forgot({}, 'zh-HK'); // stored default zh-TW wins over the header
    await setLocale(id, 'en');
    await forgot({ locale: 'zh-HK' }, 'zh-TW');
    await forgot({}, 'zh-HK');
    expect(mail.map((m) => m.lang)).toEqual(['zh-TW', 'zh-HK', 'en']);
    const rpc = await books().requestPasswordReset({ email: 'forgot-lang@example.com', turnstileToken: 'ok', locale: 'zh-TW' });
    expect(rpc).toMatchObject({ ok: true });
    expect(mail.at(-1)?.lang).toBe('zh-TW');
  });

  it('changePassword over RPC: explicit locale > stored locale', async () => {
    const id = await seedUser({ email: 'chpw-lang@example.com', password: 'old-password-1' });
    await setLocale(id, 'zh-HK');
    await books().changePassword({ userId: id, currentPassword: 'old-password-1', newPassword: 'new-password-2' });
    await books().changePassword({ userId: id, currentPassword: 'new-password-2', newPassword: 'new-password-3', locale: 'en' });
    expect(mail.map((m) => [m.type, m.lang])).toEqual([
      ['security_notice', 'zh-HK'],
      ['security_notice', 'en'],
    ]);
  });
});
