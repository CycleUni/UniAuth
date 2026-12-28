import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { createSanction } from '../src/services/sanctions';
import type { AuthEventMessage } from '../src/services/events';
import { API, books, call, cou, login, seedUser, setAudiences, stubIdp, stubTurnstile, GOOGLE_ISS, type Idp, NONCE } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
let n = 0;
const withGoogle = { ...env, GOOGLE_CLIENT_IDS: 'gid.apps.googleusercontent.com' };

describe('merging accounts', () => {
  let idp: Idp;
  let sent: AuthEventMessage[];
  beforeEach(async () => {
    stubTurnstile();
    setAudiences();
    idp = await stubIdp();
    sent = [];
    for (const q of [env.UNIAUTH_EVENTS_UNIBOOKS, env.UNIAUTH_EVENTS_UNICOU]) {
      vi.spyOn(q, 'send').mockImplementation((m) => {
        sent.push(m);
        return Promise.resolve(undefined as never);
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  async function pair(opts: { fromProduct?: string; toProduct?: string } = {}) {
    const k = ++n;
    const keep = await seedUser({ email: `keep${k}@example.com`, password: PW });
    const gone = await seedUser({ email: `gone${k}@example.com`, password: PW });
    for (const id of [keep, gone]) await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    for (const [id, p] of [
      [keep, opts.toProduct],
      [gone, opts.fromProduct],
    ] as const) {
      if (p)
        await d1
          .prepare('INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, 1, 2)')
          .bind(id, p)
          .run();
    }
    const sub = `g-${k}`;
    await d1
      .prepare(
        "INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('google', ?, ?, ?, 1, 1)",
      )
      .bind(sub, gone, `gone${k}@example.com`)
      .run();
    const keepCookie = await login(`keep${k}@example.com`, PW);
    const goneCookie = await login(`gone${k}@example.com`, PW);
    const credential = await idp.mint({
      iss: GOOGLE_ISS,
      aud: 'gid.apps.googleusercontent.com',
      sub,
      email: `gone${k}@example.com`,
      email_verified: true,
    });
    const res = await app.request(
      `${API}/me/identities/google`,
      {
        method: 'POST',
        body: JSON.stringify({ credential, nonce: NONCE }),
        headers: { 'Content-Type': 'application/json', Cookie: keepCookie },
      },
      withGoogle,
    );
    expect(res.status).toBe(409);
    const body = await res.json<{ error: { code: string; mergeToken: string } }>();
    expect(body.error.code).toBe('auth.errIdentityTaken');
    return { keep, gone, keepCookie, goneCookie, mergeToken: body.error.mergeToken, k };
  }

  it('folds an account that no product knows straight into the signed-in one', async () => {
    const p = await pair();
    const res = await call('POST', '/me/merge', { merge_token: p.mergeToken }, p.keepCookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'done' });
    expect(await (await call('GET', '/me', undefined, p.keepCookie)).json()).toMatchObject({
      id: p.keep,
      identities: [{ provider: 'google' }],
    });
    expect((await call('GET', '/me', undefined, p.goneCookie)).status).toBe(401);
    const row = await d1.prepare('SELECT deleted_at FROM users WHERE id = ?').bind(p.gone).first<{ deleted_at: number | null }>();
    expect(row?.deleted_at).not.toBeNull();
    // A product must not take the retired account for a deleted one, also after the request row was cleaned up (30 days).
    expect(await cou().checkSession({ userId: p.gone })).toMatchObject({ data: { status: 'deleted', deletion: 'merged' } });
    await d1.prepare('DELETE FROM merge_requests WHERE from_user_id = ?').bind(p.gone).run();
    expect(await cou().checkSession({ userId: p.gone })).toMatchObject({ data: { status: 'deleted', deletion: 'merged' } });
    expect(
      (
        await app.request(
          `${API}/auth/login`,
          {
            method: 'POST',
            body: JSON.stringify({ email: `gone${p.k}@example.com`, password: PW, turnstile: 'ok' }),
            headers: { 'Content-Type': 'application/json' },
          },
          env,
        )
      ).status,
    ).toBe(401);
    expect((await call('POST', '/me/merge', { merge_token: p.mergeToken }, p.keepCookie)).status).toBe(400); // single use
  });

  it('never hands the merged-away account’s staff roles to the surviving one', async () => {
    const p = await pair();
    await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(p.gone).run();
    await d1
      .prepare(
        "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES ('mr-1', ?, 'unibooks_admin', 'global', '', 1), ('mr-2', ?, 'terms_editor', 'global', '', 1)",
      )
      .bind(p.gone, p.keep)
      .run();
    expect((await call('POST', '/me/merge', { merge_token: p.mergeToken }, p.keepCookie)).status).toBe(200);
    const rows = await d1.prepare('SELECT user_id, role FROM staff_roles WHERE id IN (?, ?) ORDER BY id').bind('mr-1', 'mr-2').all();
    expect(rows.results).toEqual([{ user_id: p.keep, role: 'terms_editor' }]); // the survivor keeps its own, gains nothing
    const gone = await d1.prepare('SELECT is_platform_admin FROM users WHERE id = ?').bind(p.gone).first<{ is_platform_admin: number }>();
    expect(gone?.is_platform_admin).toBe(0);
  });

  it('waits for the product to move its data, then folds; a refusal changes nothing', async () => {
    const ok = await pair({ fromProduct: 'unibooks' });
    const res = await call('POST', '/me/merge', { merge_token: ok.mergeToken }, ok.keepCookie);
    expect(res.status).toBe(202);
    const { requestId } = await res.json<{ requestId: string }>();
    expect(sent).toMatchObject([{ type: 'account.merged', requestId, fromUserId: ok.gone, toUserId: ok.keep }]);
    expect(await (await call('GET', `/me/merge/${requestId}`, undefined, ok.keepCookie)).json()).toMatchObject({ status: 'pending' });
    expect((await call('GET', '/me', undefined, ok.goneCookie)).status).toBe(200); // not yet

    expect(await cou().ackMerge({ requestId, ok: true })).toMatchObject({ ok: false, code: 'common.errNotFound' }); // not a product of this request
    expect(await books().ackMerge({ requestId, ok: true })).toEqual({ ok: true, data: { status: 'done' } });
    expect(await books().ackMerge({ requestId, ok: true })).toEqual({ ok: true, data: { status: 'done' } });
    expect((await call('GET', '/me', undefined, ok.goneCookie)).status).toBe(401);
    expect(await (await call('GET', '/me/overview', undefined, ok.keepCookie)).json()).toMatchObject({
      products: [{ clientId: 'unibooks' }],
    });

    const refused = await pair({ fromProduct: 'unibooks' });
    const { requestId: r2 } = await (
      await call('POST', '/me/merge', { merge_token: refused.mergeToken }, refused.keepCookie)
    ).json<{ requestId: string }>();
    expect(await books().ackMerge({ requestId: r2, ok: false, reason: 'has open orders' })).toEqual({
      ok: true,
      data: { status: 'failed' },
    });
    expect(await (await call('GET', `/me/merge/${r2}`, undefined, refused.keepCookie)).json()).toMatchObject({
      status: 'failed',
      reason: 'has open orders',
    });
    expect((await call('GET', '/me', undefined, refused.goneCookie)).status).toBe(200);
    expect(await books().ackMerge({ requestId: r2, ok: true })).toEqual({ ok: true, data: { status: 'failed' } });
  });

  it('does not merge accounts that used different products, or while another merge is pending', async () => {
    const cross = await pair({ fromProduct: 'unibooks', toProduct: 'unicou' });
    expect(await (await call('POST', '/me/merge', { merge_token: cross.mergeToken }, cross.keepCookie)).json()).toMatchObject({
      error: { code: 'common.errConflict', fields: { merge: 'cross_product' } },
    });

    const first = await pair({ fromProduct: 'unibooks' });
    expect((await call('POST', '/me/merge', { merge_token: first.mergeToken }, first.keepCookie)).status).toBe(202);
    const again = await app.request(
      `${API}/me/identities/google`,
      {
        method: 'POST',
        body: JSON.stringify({
          credential: await idp.mint({
            iss: GOOGLE_ISS,
            aud: 'gid.apps.googleusercontent.com',
            sub: `g-${first.k}`,
            email: `gone${first.k}@example.com`,
            email_verified: true,
          }),
          nonce: NONCE,
        }),
        headers: { 'Content-Type': 'application/json', Cookie: first.keepCookie },
      },
      withGoogle,
    );
    const token = (await again.json<{ error: { mergeToken: string } }>()).error.mergeToken;
    expect((await call('POST', '/me/merge', { merge_token: token }, first.keepCookie)).status).toBe(409);
  });

  it('only the account that asked can use the token, and a stale request times out', async () => {
    const p = await pair({ fromProduct: 'unicou' });
    expect((await call('POST', '/me/merge', { merge_token: p.mergeToken }, p.goneCookie)).status).toBe(400);
    const res = await call('POST', '/me/merge', { merge_token: p.mergeToken }, p.keepCookie);
    const { requestId } = await res.json<{ requestId: string }>();
    await d1.prepare('UPDATE merge_requests SET created_at = 1 WHERE id = ?').bind(requestId).run();
    expect(await (await call('GET', `/me/merge/${requestId}`, undefined, p.keepCookie)).json()).toMatchObject({
      status: 'failed',
      reason: 'timeout',
    });
    expect(await cou().ackMerge({ requestId, ok: true })).toEqual({ ok: true, data: { status: 'failed' } });
    expect((await call('GET', '/me', undefined, p.goneCookie)).status).toBe(200);
  });

  describe('sanctions cannot be laundered by merging', () => {
    const activeOn = async (id: string) =>
      (
        await d1
          .prepare(
            'SELECT kind, reason_code, public_note FROM account_sanctions WHERE user_id = ? AND lifted_at IS NULL ORDER BY created_at',
          )
          .bind(id)
          .all<{ kind: string; reason_code: string; public_note: string | null }>()
      ).results;
    const isActive = async (id: string) =>
      (await d1.prepare('SELECT is_active FROM users WHERE id = ?').bind(id).first<{ is_active: number }>())?.is_active;
    const staff = () => seedUser({ email: `merge-staff${++n}@example.com`, password: PW });

    it('refuses to merge a sanctioned account (ban, suspension or lock) into a clean one; nothing moves', async () => {
      for (const input of [
        { kind: 'ban', reasonCode: 'fraud', publicNote: 'fake listings' },
        { kind: 'suspension', reasonCode: 'spam', publicNote: 'cool off', expiresAt: Date.now() + 86_400_000 },
        { kind: 'security_lock', reasonCode: 'security' },
      ] as const) {
        const p = await pair();
        await createSanction(env, await staff(), p.gone, input);
        const res = await call('POST', '/me/merge', { merge_token: p.mergeToken }, p.keepCookie);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: 'auth.errAccountDisabled' } });
        expect(await isActive(p.keep)).toBe(1);
        expect(await activeOn(p.keep)).toEqual([]);
        expect(
          (await d1.prepare('SELECT deleted_at FROM users WHERE id = ?').bind(p.gone).first<{ deleted_at: number | null }>())?.deleted_at,
        ).toBeNull();
        expect(await d1.prepare('SELECT 1 AS x FROM merge_requests WHERE from_user_id = ?').bind(p.gone).first()).toBeNull();
      }
    });

    it('carries a sanction imposed while the merge waits for a product over to the surviving account', async () => {
      const p = await pair({ fromProduct: 'unibooks' });
      const { requestId } = await (
        await call('POST', '/me/merge', { merge_token: p.mergeToken }, p.keepCookie)
      ).json<{ requestId: string }>();
      await createSanction(env, await staff(), p.gone, {
        kind: 'ban',
        reasonCode: 'fraud',
        publicNote: 'fake listings',
        internalNote: 'staff only',
      });
      expect(await books().ackMerge({ requestId, ok: true })).toEqual({ ok: true, data: { status: 'done' } });
      expect(await activeOn(p.keep)).toEqual([{ kind: 'ban', reason_code: 'fraud', public_note: 'fake listings' }]);
      expect(await isActive(p.keep)).toBe(0);
      expect((await call('GET', '/me', undefined, p.keepCookie)).status).toBe(401); // its sessions are gone
      expect(
        (
          await app.request(
            `${API}/auth/login`,
            {
              method: 'POST',
              body: JSON.stringify({ email: `keep${p.k}@example.com`, password: PW, turnstile: 'ok' }),
              headers: { 'Content-Type': 'application/json' },
            },
            env,
          )
        ).status,
      ).toBe(403);
    });

    it('does not carry lifted sanctions, and merges normally when none is in force', async () => {
      const p = await pair({ fromProduct: 'unibooks' });
      const { requestId } = await (
        await call('POST', '/me/merge', { merge_token: p.mergeToken }, p.keepCookie)
      ).json<{ requestId: string }>();
      const { id } = await createSanction(env, await staff(), p.gone, { kind: 'ban', reasonCode: 'fraud', publicNote: 'x' });
      await d1.prepare('UPDATE account_sanctions SET lifted_at = 5 WHERE id = ?').bind(id).run();
      await d1.prepare('UPDATE users SET is_active = 1 WHERE id = ?').bind(p.gone).run();
      expect(await books().ackMerge({ requestId, ok: true })).toEqual({ ok: true, data: { status: 'done' } });
      expect(await activeOn(p.keep)).toEqual([]);
      expect(await isActive(p.keep)).toBe(1);
      expect((await call('GET', '/me', undefined, p.keepCookie)).status).toBe(200);
    });
  });
});
