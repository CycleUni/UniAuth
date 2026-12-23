import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { patchClient } from '../src/services/admin';
import { API, call, login, production, putRole, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

// Client settings decide where codes go, which origins WebAuthn trusts and which ID tokens count: strict allow-lists, platform-admin only for the
// trust anchors, and the audit trail keeps the values.
let n = 0;
async function person(kind: 'platform' | 'client_admin') {
  const email = `clients${++n}@example.com`;
  const id = await seedUser({ email, password: 'right-password' });
  if (kind === 'platform') await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
  else await putRole(id, 'client_admin');
  return { id, cookie: await login(email, 'right-password') };
}
const reset = () =>
  d1
    .prepare(
      "UPDATE clients SET redirect_uris = '[]', allowed_origins = '[]', google_audiences = '[]', apple_audiences = '[]' WHERE id = 'unibooks'",
    )
    .run();
const status = async (cookie: string, body: unknown) => (await call('PATCH', '/admin/clients/unibooks', body, cookie)).status;

describe('client settings are an allow-list', () => {
  beforeEach(() => {
    stubTurnstile();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await reset();
  });

  it('refuses http, wildcards, credentials, fragments and unlisted custom schemes in redirect URIs', async () => {
    const { cookie } = await person('platform');
    for (const bad of [
      'http://unibooks.app/cb',
      'https://*.unibooks.app/cb',
      'https://user:pw@unibooks.app/cb',
      'https://unibooks.app/cb#x',
      'https://unibooks.app\\@evil.test/cb',
      'com.cycleuni.app:/sso', // a custom scheme is not on for this client
      'javascript:alert(1)',
      'ftp://unibooks.app/cb',
    ]) {
      expect([bad, await status(cookie, { redirectUris: [bad] })]).toEqual([bad, 400]);
    }
    expect(
      await status(cookie, { redirectUris: ['https://unibooks.app/auth/callback', 'http://localhost:5173/cb', 'http://[::1]:8787/cb'] }),
    ).toBe(200);
  });

  it('a custom app scheme is accepted only where CLIENT_APP_SCHEMES lists it for that client', async () => {
    const { cookie } = await person('platform');
    const patch = (e: typeof env) =>
      app.request(
        `${API}/admin/clients/unibooks`,
        {
          method: 'PATCH',
          body: JSON.stringify({ redirectUris: ['com.cycleuni.app:/sso'] }),
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
        },
        e,
      );
    expect((await patch({ ...env, CLIENT_APP_SCHEMES: 'unicou=com.cycleuni.app' })).status).toBe(400); // another client's scheme
    expect((await patch({ ...env, CLIENT_APP_SCHEMES: 'unicou=com.cycleuni.app;unibooks=com.cycleuni.app' })).status).toBe(200);
    // Stored once, it stays while the rest of the list is edited.
    expect(await status(cookie, { redirectUris: ['com.cycleuni.app:/sso', 'https://unibooks.app/auth/callback'] })).toBe(200);
  });

  it("allowed origins are exactly https origins; audiences have their provider's shape", async () => {
    const { cookie } = await person('platform');
    for (const bad of [
      'https://unibooks.app/',
      'https://unibooks.app/path',
      'https://*.unibooks.app',
      'http://unibooks.app',
      'https://u@unibooks.app',
      'unibooks.app',
      'android:apk-key-hash:short',
      `android:apk-key-hash:${'A'.repeat(42)}=`,
      `android:com.cycleuni.unicou:${'A'.repeat(43)}`,
    ]) {
      expect([bad, await status(cookie, { allowedOrigins: [bad] })]).toEqual([bad, 400]);
    }
    expect(await status(cookie, { allowedOrigins: ['https://unibooks.app', 'http://localhost:5173'] })).toBe(200);
    expect(await status(cookie, { allowedOrigins: [`android:apk-key-hash:${'aB3_-'.repeat(8)}xyz`] })).toBe(200);
    expect(await status(cookie, { googleAudiences: ['gid'] })).toBe(400);
    expect(
      await status(cookie, { googleAudiences: ['123-abc.apps.googleusercontent.com'], appleAudiences: ['com.cycleuni.unibooks'] }),
    ).toBe(200);
    expect(await status(cookie, { appleAudiences: ['*'] })).toBe(400);
  });

  it('localhost over http is for development only: production refuses it', async () => {
    const { id } = await person('platform');
    const prod = production();
    await expect(
      patchClient(prod, id, 'unibooks', { redirectUris: ['http://localhost:5173/cb'] }, { platformAdmin: true }),
    ).rejects.toMatchObject({
      code: 'common.errValidation',
    });
    await expect(
      patchClient(prod, id, 'unibooks', { allowedOrigins: ['http://localhost:5173'] }, { platformAdmin: true }),
    ).rejects.toMatchObject({
      code: 'common.errValidation',
    });
    await patchClient(prod, id, 'unibooks', { redirectUris: ['https://unibooks.app/auth/callback'] }, { platformAdmin: true });
  });

  it('origins and audiences are platform-admin only; redirect URIs and the active flag are client_admin work', async () => {
    const { cookie } = await person('client_admin');
    expect(await status(cookie, { allowedOrigins: ['https://unibooks.app'] })).toBe(403);
    expect(await status(cookie, { googleAudiences: ['123-abc.apps.googleusercontent.com'] })).toBe(403);
    expect(await status(cookie, { appleAudiences: ['com.cycleuni.unibooks'] })).toBe(403);
    expect(await status(cookie, { redirectUris: ['https://unibooks.app/auth/callback'], isActive: true })).toBe(200);
    // Sending the stored value again changes nothing, so it needs nothing more.
    expect(await status(cookie, { allowedOrigins: [] })).toBe(200);
  });

  it('the audit row keeps the values before and after, for the fields that changed only', async () => {
    const { id, cookie } = await person('platform');
    await status(cookie, { allowedOrigins: ['https://unibooks.app'], isActive: true });
    await status(cookie, { allowedOrigins: ['https://unibooks.app', 'https://www.unibooks.app'], isActive: true });
    const rows = (
      await d1
        .prepare("SELECT detail_json FROM audit_events WHERE action = 'admin.client_updated' AND actor_id = ? ORDER BY at, id")
        .bind(id)
        .all<{ detail_json: string }>()
    ).results.map((r) => JSON.parse(r.detail_json) as { fields: string[]; changes: Record<string, { before: unknown; after: unknown }> });
    expect(rows.at(-1)).toEqual({
      fields: ['allowedOrigins'],
      changes: { allowedOrigins: { before: ['https://unibooks.app'], after: ['https://unibooks.app', 'https://www.unibooks.app'] } },
    });
  });
});
