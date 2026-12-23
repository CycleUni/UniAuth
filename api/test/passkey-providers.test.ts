/** Which password manager or device made a passkey (its AAGUID): the name and icon shown for it, its default name, and renaming. */
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { providerOf } from '../src/lib/passkeyProviders';
import { webauthn } from '../src/services/passkeys';
import { API, books, call, captureMail, data, login, putPasskey, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const GOOGLE = 'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4';
const MANAGED = 'dd4ec289-e01d-41c9-bb89-70fa845d4bf2'; // has a dark icon of its own
const ZERO = '00000000-0000-0000-0000-000000000000';
const PW = 'right-password';
const ICON = /^https:\/\/cycleuni\.com\/account\/passkey-icons\/[0-9a-f]{12}\.(svg|png|jpg)$/;
let n = 0;
async function account() {
  const email = `prov${++n}@example.com`;
  const id = await seedUser({ email, password: PW });
  return { id, email, cookie: await login(email, PW) };
}
interface Listed {
  id: string;
  name: string;
  aaguid: string | null;
  provider: string | null;
  iconLight: string | null;
  iconDark: string | null;
}

beforeEach(stubTurnstile);
afterEach(() => vi.restoreAllMocks());

describe('passkey providers', () => {
  it('knows a provider by its AAGUID, whatever the case, and nothing about a zero, unknown or missing one', () => {
    const google = providerOf(env, GOOGLE);
    expect(google.provider).toBe('Google Password Manager');
    expect(google.iconLight).toMatch(ICON);
    expect(google.iconDark).toBe(google.iconLight); // one picture for both
    expect(providerOf(env, GOOGLE.toUpperCase())).toEqual(google);
    const managed = providerOf(env, MANAGED);
    expect(managed.iconDark).toMatch(ICON);
    expect(managed.iconDark).not.toBe(managed.iconLight);
    expect(providerOf(env, 'b5397666-4885-aa6b-cebf-e52262a439a2')).toEqual({
      provider: 'Chromium Browser',
      iconLight: null,
      iconDark: null,
    });
    for (const none of [ZERO, 'aaguid-1', 'constructor', '', null]) {
      expect(providerOf(env, none)).toEqual({ provider: null, iconLight: null, iconDark: null });
    }
  });

  it('is listed with each passkey: /me/passkeys, /me/overview and the RPC', async () => {
    const a = await account();
    for (const [i, aaguid] of [GOOGLE, ZERO, null].entries()) {
      const id = await putPasskey(a.id);
      await d1
        .prepare('UPDATE passkeys SET aaguid = ?, created_at = ? WHERE id = ?')
        .bind(aaguid, i + 1, id)
        .run();
    }
    const { passkeys } = await (await call('GET', '/me/passkeys', undefined, a.cookie)).json<{ passkeys: Listed[] }>();
    expect(passkeys).toMatchObject([
      { name: 'Test', aaguid: GOOGLE, provider: 'Google Password Manager', iconLight: expect.stringMatching(ICON) as string },
      { aaguid: ZERO, provider: null, iconLight: null, iconDark: null },
      { aaguid: null, provider: null, iconLight: null, iconDark: null },
    ]);
    expect((await (await call('GET', '/me/overview', undefined, a.cookie)).json<{ passkeys: Listed[] }>()).passkeys).toEqual(passkeys);
    expect(data(await books().listPasskeys({ userId: a.id })).passkeys).toEqual(passkeys);
  });

  it('names a new passkey after its provider, unless the person named it or the provider is unknown', async () => {
    const mail = captureMail();
    const a = await account();
    const register = async (id: string, aaguid: string, name?: string) => {
      const { challengeId } = await (
        await call('POST', '/me/passkeys/register/options', undefined, a.cookie)
      ).json<{ challengeId: string }>();
      vi.spyOn(webauthn, 'verifyRegistrationResponse').mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: { id, publicKey: new Uint8Array([1]), counter: 0 },
          credentialDeviceType: 'multiDevice',
          credentialBackedUp: true,
          aaguid,
        },
      } as never);
      const response = {
        id,
        rawId: id,
        type: 'public-key',
        response: { clientDataJSON: 'x', attestationObject: 'y' },
        clientExtensionResults: {},
      };
      const res = await call('POST', '/me/passkeys/register/verify', { challenge_id: challengeId, response, name }, a.cookie);
      expect(res.status).toBe(201);
      return (await res.json<{ name: string }>()).name;
    };
    expect(await register(`d1-${a.id}`, GOOGLE)).toBe('Google Password Manager');
    expect(mail.at(-1)).toMatchObject({ type: 'passkey_added', passkeyName: 'Google Password Manager' });
    expect(await register(`d2-${a.id}`, GOOGLE, 'My phone')).toBe('My phone');
    expect(await register(`d3-${a.id}`, GOOGLE, '  ')).toBe('Google Password Manager');
    expect(await register(`d4-${a.id}`, ZERO)).toBe('Passkey (synced)');
    // A catalogue name longer than the column takes.
    expect((await register(`d5-${a.id}`, '5ca1ab1e-1337-fa57-f1d0-a117e71ca702')).length).toBe(60);
  });
});

describe('PATCH /me/passkeys/:id', () => {
  it('renames an own passkey, trimmed; refuses an empty or too long name', async () => {
    const a = await account();
    const id = await putPasskey(a.id);
    const res = await call('PATCH', `/me/passkeys/${id}`, { name: '  Work laptop ' }, a.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, name: 'Work laptop' });
    for (const body of [{ name: '   ' }, { name: 'x'.repeat(61) }, { name: 5 }, {}]) {
      expect((await call('PATCH', `/me/passkeys/${id}`, body, a.cookie)).status).toBe(400);
    }
    expect((await call('PATCH', `/me/passkeys/${id}`, { name: ` ${'x'.repeat(60)} ` }, a.cookie)).status).toBe(200);
  });

  it('is only for the owner, signed in, from our own origin', async () => {
    const a = await account();
    const b = await account();
    const id = await putPasskey(a.id);
    expect((await call('PATCH', `/me/passkeys/${id}`, { name: 'Mine now' }, b.cookie)).status).toBe(404);
    expect((await call('PATCH', `/me/passkeys/${id}`, { name: 'x' })).status).toBe(401);
    const cross = await app.request(
      `${API}/me/passkeys/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ name: 'x' }),
        headers: { 'Content-Type': 'application/json', Cookie: a.cookie, Origin: 'https://evil.example' },
      },
      env,
    );
    expect(cross.status).toBe(403);
    expect((await d1.prepare('SELECT name FROM passkeys WHERE id = ?').bind(id).first<{ name: string }>())?.name).toBe('Test');
  });
});
