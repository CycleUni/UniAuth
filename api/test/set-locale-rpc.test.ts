import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { books, cou, data, seedUser, versionOf } from './helpers';

const row = async (id: string) =>
  (await env.UNIAUTH_DB.prepare('SELECT locale, updated_at FROM users WHERE id = ?')
    .bind(id)
    .first<{ locale: string; updated_at: number }>()) ?? {
    locale: '',
    updated_at: 0,
  };

describe('setLocale over RPC', () => {
  it('stores the locale, bumps profileVersion, shows to the other product and writes one audit row with the client id', async () => {
    const id = await seedUser({ email: 'setloc1@example.com' });
    const before = await row(id);
    const standingBefore = await versionOf(id);
    for (const locale of ['zh-HK', 'en', 'zh-TW'] as const) {
      const out = data(await books().setLocale({ userId: id, locale }));
      expect(out.locale).toBe(locale);
      expect((await row(id)).locale).toBe(locale);
      expect(out.profileVersion).toBe((await row(id)).updated_at);
    }
    expect((await row(id)).updated_at).toBeGreaterThanOrEqual(before.updated_at);
    expect(await versionOf(id)).toBe(standingBefore); // not a standing change
    data(await books().setLocale({ userId: id, locale: 'zh-HK' }));
    const seen = data(await cou().getStanding({ userId: id }));
    expect(seen.user).toMatchObject({ locale: 'zh-HK', profileVersion: (await row(id)).updated_at });
    const audits = await env.UNIAUTH_DB.prepare(
      "SELECT actor_id, actor_kind, client_id, detail_json FROM audit_events WHERE action = 'account.locale_changed' AND actor_id = ? ORDER BY at, id",
    )
      .bind(id)
      .all<{ actor_id: string; actor_kind: string; client_id: string; detail_json: string }>();
    expect(audits.results).toHaveLength(4);
    expect(audits.results[3]).toMatchObject({ actor_kind: 'client', client_id: 'unibooks', detail_json: '{"locale":"zh-HK"}' });
  });

  it('records the calling product from the binding', async () => {
    const id = await seedUser({ email: 'setloc2@example.com' });
    data(await cou().setLocale({ userId: id, locale: 'en' }));
    const a = await env.UNIAUTH_DB.prepare("SELECT client_id FROM audit_events WHERE action = 'account.locale_changed' AND actor_id = ?")
      .bind(id)
      .first<{ client_id: string }>();
    expect(a?.client_id).toBe('unicou');
  });

  it('refuses an invalid locale, an unknown user and a deleted one, and writes nothing', async () => {
    const id = await seedUser({ email: 'setloc3@example.com' });
    for (const locale of ['fr', 'zh-CN', '', 'EN', 5]) {
      expect(await books().setLocale({ userId: id, locale })).toMatchObject({ ok: false, code: 'common.errValidation' });
    }
    expect(await books().setLocale({ userId: id })).toMatchObject({ ok: false, code: 'common.errValidation' });
    expect(await books().setLocale({ userId: 'nobody', locale: 'en' })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    await env.UNIAUTH_DB.prepare('UPDATE users SET deleted_at = 5 WHERE id = ?').bind(id).run();
    expect(await books().setLocale({ userId: id, locale: 'en' })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    expect((await row(id)).locale).toBe('zh-TW');
    const n = await env.UNIAUTH_DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'account.locale_changed' AND actor_id IN (?, 'nobody')",
    )
      .bind(id)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it('is refused for a deactivated product', async () => {
    const id = await seedUser({ email: 'setloc4@example.com' });
    await env.UNIAUTH_DB.prepare("UPDATE clients SET is_active = 0 WHERE id = 'unicou'").run();
    try {
      expect(await cou().setLocale({ userId: id, locale: 'en' })).toMatchObject({ ok: false, code: 'common.errForbidden' });
    } finally {
      await env.UNIAUTH_DB.prepare("UPDATE clients SET is_active = 1 WHERE id = 'unicou'").run();
    }
    expect((await row(id)).locale).toBe('zh-TW');
  });
});
