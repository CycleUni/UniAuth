import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMail } from '../src/mail/render';
import { MAIL_LANGS } from '../src/mail/types';
import { GOOGLE_ISS, books, captureMail, seedUser, setAudiences, stubIdp, type Idp, NONCE } from './helpers';
import { d1 } from './pg';

// Linking a provider to an account by e-mail match: the owner of the mailbox is told, and an account that asks for a passkey is never
// opened by the match alone.
const token = (idp: Idp, sub: string, email: string) =>
  idp.mint({ iss: GOOGLE_ISS, aud: 'gid.apps.googleusercontent.com', sub, email, email_verified: true });
const links = async (id: string) =>
  (await d1.prepare('SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ?').bind(id).first<{ n: number }>())?.n;

describe('linking by e-mail', () => {
  let idp: Idp;
  beforeAll(() => {
    setAudiences();
  });
  beforeEach(async () => {
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());

  it('sends a security notice to the account address, in its language', async () => {
    const mail = captureMail();
    const id = await seedUser({ email: 'owner-link@example.com', password: 'right-password' });
    await d1.prepare("UPDATE users SET locale = 'zh-HK' WHERE id = ?").bind(id).run();
    const res = await books().signInWithIdToken({
      provider: 'google',
      credential: await token(idp, 'gl1', 'owner-link@example.com'),
      nonce: NONCE,
    });
    expect(res.ok).toBe(true);
    expect(mail).toMatchObject([
      { type: 'security_notice', kind: 'identityLinked', to: 'owner-link@example.com', lang: 'zh-HK', detail: 'Google' },
    ]);
    // A later sign-in with the linked identity is not a link: no second notice.
    await books().signInWithIdToken({ provider: 'google', credential: await token(idp, 'gl1', 'owner-link@example.com'), nonce: NONCE });
    expect(mail).toHaveLength(1);
  });

  it('does not link, sign in or send anything for an account that requires a passkey', async () => {
    const mail = captureMail();
    const id = await seedUser({ email: 'pk-link@example.com', password: 'right-password' });
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
    const res = await books().signInWithIdToken({
      provider: 'google',
      credential: await token(idp, 'gl2', 'pk-link@example.com'),
      nonce: NONCE,
    });
    expect(res).toMatchObject({ ok: false, code: 'auth.errSecondFactorRequired' });
    expect(await links(id)).toBe(0);
    expect(mail).toEqual([]);
    // Linked by its owner, the same Google account is enough on its own.
    await d1
      .prepare(
        "INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('google', 'gl2', ?, 'pk-link@example.com', 1, 1)",
      )
      .bind(id)
      .run();
    const linked = await books().signInWithIdToken({
      provider: 'google',
      credential: await token(idp, 'gl2', 'pk-link@example.com'),
      nonce: NONCE,
    });
    expect(linked).toMatchObject({ ok: true, data: { user: { id } } });
  });

  it('the notice is rendered in every language, with the provider and the way to reset the password', () => {
    for (const lang of MAIL_LANGS) {
      const built = buildMail(
        { type: 'security_notice', kind: 'identityLinked', to: 'a@example.com', name: '', lang, detail: '<b>Google</b>' },
        { SITE_ORIGIN: 'https://cycleuni.com', ABOUT_CYCLEUNI: 'https://cycleuni.com/about/' },
      );
      expect(built?.subject).toContain('CycleUni');
      expect(built?.html).toContain('&lt;b&gt;Google&lt;/b&gt;');
      expect(built?.html).toContain('/account/forgot-password');
    }
  });
});
