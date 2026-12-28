import { env } from 'cloudflare:workers';
import { vi } from 'vitest';
import { sha256Hex } from '../src/lib/crypto';
import { app } from '../src/app';
import { hashPassword, randomToken } from '../src/lib/crypto';
import { _resetKeyCache } from '../src/lib/oidc';
import { s256 } from '../src/lib/pkce';
import type { MailMessage } from '../src/mail/types';
import { UniBooksClient, UniCouClient } from '../src/rpc';
import { d1 } from './pg';

export const API = '/account/api';
export const REDIRECT = 'https://unibooks.app/auth/callback';

const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
export const books = () => new UniBooksClient(ctx, env);
export const cou = () => new UniCouClient(ctx, env);
/** The same bindings with `ENVIRONMENT` set to production: rules that apply only there (dormant staff powers, passkey enforcement). */
export const production = () => ({ ...env, ENVIRONMENT: 'production' as const }) as typeof env;
type ClientVar = 'CLIENT_ORIGINS' | 'CLIENT_REDIRECT_URIS' | 'CLIENT_GOOGLE_AUDIENCES' | 'CLIENT_APPLE_AUDIENCES';
/** What one of the per-product settings holds for a client, for the rest of the file (or until set again). */
export function setClient(name: ClientVar, clientId: string, entries: string[]): void {
  const e = env as Partial<Record<ClientVar, string>>;
  const others = (e[name] ?? '').split(';').filter((p) => p && !p.startsWith(`${clientId}=`));
  e[name] = [...others, `${clientId}=${entries.join(',')}`].join(';');
}
export const setOrigins = (clientId: string, origins: string[]) => {
  setClient('CLIENT_ORIGINS', clientId, origins);
};
/** `CLIENTS_OFF` for the rest of the file (or until set again). */
export function setOff(...ids: string[]): void {
  (env as { CLIENTS_OFF?: string }).CLIENTS_OFF = ids.join(',');
}
export const booksIn = (e: typeof env) => new UniBooksClient(ctx, e);
export const couIn = (e: typeof env) => new UniCouClient(ctx, e);

/** Unwrap an RPC Result in a test: the data, or a loud failure naming the error code. */
export function data<T>(r: { ok: true; data: T } | { ok: false; code: string }): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r.data;
}

/** A staff role written straight to D1 (no HTTP, no event): for tests that are not about granting. */
export async function putRole(userId: string, role: string, scopeType = 'global', scopeValue = ''): Promise<void> {
  await d1
    .prepare('INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, granted_by, created_at) VALUES (?, ?, ?, ?, ?, NULL, 1)')
    .bind(crypto.randomUUID(), userId, role, scopeType, scopeValue)
    .run();
}

/** A passkey row without the ceremony (the standing only looks at whether one exists). */
export async function putPasskey(userId: string): Promise<string> {
  const id = `pk-${crypto.randomUUID()}`;
  await d1
    .prepare(
      "INSERT INTO passkeys (id, user_id, public_key, counter, device_type, name, rp_id, created_at) VALUES (?, ?, 'k', 0, 'singleDevice', 'Test', 'cycleuni.com', 1)",
    )
    .bind(id, userId)
    .run();
  return id;
}

export async function putIdentity(userId: string, provider: 'google' | 'apple' | 'sso' = 'google'): Promise<void> {
  await d1
    .prepare(
      'INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at, last_used_at) VALUES (?, ?, ?, NULL, 0, 1, 1)',
    )
    .bind(provider, `sub-${crypto.randomUUID()}`, userId)
    .run();
}

export const versionOf = async (userId: string): Promise<number> =>
  (await d1.prepare('SELECT standing_version AS v FROM users WHERE id = ?').bind(userId).first<{ v: number }>())?.v ?? -1;

/** Capture the events the queues would get, by product. */
export function captureEvents() {
  const out = {
    books: [] as Record<string, unknown>[],
    cou: [] as Record<string, unknown>[],
    all: [] as Record<string, unknown>[],
    clear() {
      out.books.length = out.cou.length = out.all.length = 0;
    },
  };
  vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockImplementation((m) => {
    out.books.push(m);
    out.all.push(m);
    return Promise.resolve(undefined as never);
  });
  vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockImplementation((m) => {
    out.cou.push(m);
    out.all.push(m);
    return Promise.resolve(undefined as never);
  });
  return out;
}

/** Turnstile answers success for the token "ok" and failure for anything else; nothing else may leave the Worker. */
export function stubTurnstile(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://challenges.cloudflare.com/')) throw new Error(`unexpected outbound fetch: ${url}`);
    const token = (init?.body as URLSearchParams).get('response');
    return Promise.resolve(Response.json({ success: token === 'ok' }));
  });
}

export async function seedUser(opts: {
  email: string;
  password?: string;
  id?: string;
  active?: boolean;
  username?: string;
  /** Default true: a seeded account has confirmed its address (sign-in is refused for an unconfirmed one). */
  verified?: boolean;
}): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  await d1
    .prepare(
      'INSERT INTO users (id, email, password_hash, username, display_name, is_active, email_verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)',
    )
    .bind(
      id,
      opts.email,
      opts.password ? await hashPassword(opts.password) : null,
      opts.username ?? null,
      opts.email.split('@')[0],
      opts.active === false ? 0 : 1,
      opts.verified === false ? null : 1,
    )
    .run();
  return id;
}

export const registerRedirect = (clientId = 'unibooks', uri = REDIRECT) => {
  setClient('CLIENT_REDIRECT_URIS', clientId, [uri]);
};

export const post = (path: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) =>
  app.request(
    `${API}${path}`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    },
    env,
  );

export async function login(email: string, password: string): Promise<string> {
  const res = await post('/auth/login', { email, password, turnstile: 'ok' });
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
  const setCookie = res.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0] ?? '';
}

/** The product the person's last sign-in was recorded for. */
export const signInProduct = async (userId: string): Promise<string | null | undefined> =>
  (
    await d1
      .prepare("SELECT client_id FROM audit_events WHERE actor_id = ? AND action = 'auth.login' ORDER BY at DESC, id DESC LIMIT 1")
      .bind(userId)
      .first<{ client_id: string | null }>()
  )?.client_id;

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(32);
  return { verifier, challenge: await s256(verifier) };
}

export async function acceptAll(cookie: string, documents: string[]): Promise<void> {
  for (const document of documents) {
    const row = await d1.prepare('SELECT value FROM platform_settings WHERE key = ?').bind(`terms.${document}`).first<{ value: string }>();
    const res = await post('/consents', { document, version: row?.value }, cookie);
    if (res.status !== 204) throw new Error(`consent failed: ${res.status}`);
  }
}

/** Capture what would be queued for mail instead of queueing it. */
export function captureMail(): MailMessage[] {
  const sent: MailMessage[] = [];
  vi.spyOn(env.UNIAUTH_MAIL_QUEUE, 'send').mockImplementation((msg) => {
    sent.push(msg);
    return Promise.resolve(undefined as never);
  });
  return sent;
}

/** The link of the one account_link mail sent, as { id, token } for the one-time-token endpoints. */
export function linkParams(mail: MailMessage | undefined): { id: string; token: string } {
  if (mail?.type !== 'account_link') throw new Error('no account_link mail');
  const q = new URL(mail.path, 'https://x.test').searchParams;
  return { id: q.get('id') ?? '', token: q.get('token') ?? '' };
}

// ── a fake identity provider: our own RSA key, served as the provider's published keys ──
const b64u = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const b64uJson = (v: unknown) => b64u(new TextEncoder().encode(JSON.stringify(v)));

export interface Idp {
  mint(claims: Record<string, unknown>, opts?: { kid?: string; key?: CryptoKey }): Promise<string>;
  otherKey: CryptoKey;
  /** A school provider at https://idp.school.test: what its token / userinfo endpoints answer (null = HTTP 400), and what token requests it saw. */
  school: { token: Record<string, unknown> | null; userinfo: Record<string, unknown> | null; tokenRequests: URLSearchParams[] };
}

export async function stubIdp(): Promise<Idp> {
  _resetKeyCache();
  const gen = () =>
    crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    ) as Promise<CryptoKeyPair>;
  const good = await gen();
  const other = await gen();
  const pub = (await crypto.subtle.exportKey('jwk', good.publicKey)) as JsonWebKey;
  const school: Idp['school'] = { token: null, userinfo: null, tokenRequests: [] };
  const jwk = { kty: pub.kty, n: pub.n, e: pub.e, kid: 'k1', alg: 'RS256', use: 'sig' };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('https://challenges.cloudflare.com/')) {
      return Promise.resolve(Response.json({ success: (init?.body as URLSearchParams).get('response') === 'ok' }));
    }
    if (url === 'https://idp.school.test/jwks') return Promise.resolve(Response.json({ keys: [jwk] }));
    if (url === 'https://idp.school.test/token') {
      school.tokenRequests.push(init?.body as URLSearchParams);
      return Promise.resolve(school.token ? Response.json(school.token) : new Response('no', { status: 400 }));
    }
    if (url === 'https://idp.school.test/userinfo') {
      return Promise.resolve(school.userinfo ? Response.json(school.userinfo) : new Response('no', { status: 401 }));
    }
    if (url === 'https://www.googleapis.com/oauth2/v3/certs' || url === 'https://appleid.apple.com/auth/keys') {
      return Promise.resolve(Response.json({ keys: [jwk] }));
    }
    return Promise.reject(new Error(`unexpected outbound fetch: ${url}`));
  });
  return {
    otherKey: other.privateKey,
    school,
    async mint(claims, opts = {}) {
      const head = b64uJson({ alg: 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' });
      // Google's tokens carry the nonce of the page that asked (NONCE), unless a test names another.
      const nonce = claims.iss === GOOGLE_ISS ? { nonce: await sha256Hex(NONCE) } : {};
      const body = b64uJson({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600, ...nonce, ...claims });
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', opts.key ?? good.privateKey, new TextEncoder().encode(`${head}.${body}`));
      return `${head}.${body}.${b64u(sig)}`;
    },
  };
}

/** The raw nonce that goes with a Google token of `mint`. */
export const NONCE = 'test-nonce';
export const GOOGLE_ISS = 'https://accounts.google.com';
export const APPLE_ISS = 'https://appleid.apple.com';

export function setAudiences(google = ['gid.apps.googleusercontent.com'], apple = ['com.cycleuni.app']): void {
  for (const id of ['unibooks', 'unicou']) {
    setClient('CLIENT_GOOGLE_AUDIENCES', id, google);
    setClient('CLIENT_APPLE_AUDIENCES', id, apple);
  }
}

/** The `extra.rebindToken` of a 409 mismatch result. */
export function rebindTokenOf(res: { ok: boolean; extra?: Record<string, unknown> }): string {
  const token = res.extra?.rebindToken;
  if (typeof token !== 'string') throw new Error('no rebind token in the result');
  return token;
}

/** Any method with a JSON body and the session cookie. */
export const call = (method: string, path: string, body?: unknown, cookie?: string) =>
  app.request(
    `${API}${path}`,
    {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    },
    env,
  );
