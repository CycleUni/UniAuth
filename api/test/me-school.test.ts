/** School verification from the account page (docs/06-school-verification.md): /me/school/* over the services the RPCs use. */
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { MAX_IMAGE_BYTES } from '../src/lib/image';
import type { MailMessage } from '../src/mail/types';
import { importSchools } from '../src/services/schools';
import { API, call, captureMail, linkParams, login, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const NTU = { name: 'National Taiwan University', email_domain: 'ntu.edu.tw', region: 'TW', code: 'NTU', city: 'TPE' };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let n = 0;
let mails: MailMessage[];
beforeAll(async () => {
  await importSchools(env, [NTU], true);
});
beforeEach(() => {
  stubTurnstile();
  mails = captureMail();
});
afterEach(() => vi.restoreAllMocks());

async function person() {
  const email = `page${++n}@example.com`;
  const id = await seedUser({ email, password: 'right-password' });
  await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
  return { id, cookie: await login(email, 'right-password') };
}
const codeOf = async (res: Response) => (await res.json<{ error: { code: string } }>()).error.code;
const upload = (cookie: string, over: { body?: Uint8Array; type?: string; number?: string; headers?: Record<string, string> } = {}) =>
  app.request(
    `${API}/me/school/student-id`,
    {
      method: 'POST',
      body: over.body ?? PNG,
      headers: {
        Cookie: cookie,
        'Content-Type': over.type ?? 'image/png',
        'X-School-Id': 'TW-NTU',
        'X-Student-Number': over.number ?? 'b1234567',
        ...over.headers,
      },
    },
    env,
  );
const schoolOf = async (cookie: string) =>
  (await (await call('GET', '/me/overview', undefined, cookie)).json<{ school: Record<string, unknown[]> }>()).school;
const objects = async (userId: string) => (await env.UNIAUTH_STUDENT_IDS.list({ prefix: `student-ids/${userId}/` })).objects.length;
const stale = () => d1.prepare('UPDATE auth_sessions SET auth_time = 1').run();

describe('campus address from the account page', () => {
  it('mails a link that names no product, and proves the address when it is followed', async () => {
    const p = await person();
    const address = `s${n}@ntu.edu.tw`;
    const res = await call('POST', '/me/school/email', { address }, p.cookie);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'sent', eduEmail: address });
    const mail = mails.find((m) => m.type === 'account_link' && m.kind === 'schoolEmail');
    expect(mail).toMatchObject({ path: expect.not.stringContaining('from=') as string });
    expect((await call('POST', '/school/email/confirm', linkParams(mail))).status).toBe(200);
    expect(await schoolOf(p.cookie)).toMatchObject({ verifications: [{ schoolId: 'TW-NTU', method: 'email', live: true }] });
    expect(await d1.prepare("SELECT actor_kind, client_id FROM audit_events WHERE action = 'school.email_requested'").first()).toEqual({
      actor_kind: 'user',
      client_id: null,
    });
  });

  it('refuses an address of no school, a signed-out visitor and an old sign-in', async () => {
    const p = await person();
    expect(await codeOf(await call('POST', '/me/school/email', { address: 'a@example.com' }, p.cookie))).toBe('school.errNotSupported');
    expect((await call('POST', '/me/school/email', { address: 'a@ntu.edu.tw' })).status).toBe(401);
    await stale();
    expect(await codeOf(await call('POST', '/me/school/email', { address: 'a@ntu.edu.tw' }, p.cookie))).toBe(
      'auth.errRecentSignInRequired',
    );
    expect(mails.filter((m) => m.type === 'account_link')).toHaveLength(0);
  });
});

describe('student ID from the account page', () => {
  it('files the photo, shows it as waiting, and withdraws it with the photo deleted', async () => {
    const p = await person();
    expect((await upload(p.cookie)).status).toBe(201);
    expect(await schoolOf(p.cookie)).toMatchObject({ studentIdRequests: [{ schoolId: 'TW-NTU', status: 'pending' }] });
    expect(await objects(p.id)).toBe(1);
    expect(await codeOf(await upload(p.cookie))).toBe('school.errPending');
    expect((await call('DELETE', '/me/school/student-id/TW', undefined, p.cookie)).status).toBe(204);
    expect(await objects(p.id)).toBe(0);
    expect(await codeOf(await call('DELETE', '/me/school/student-id/TW', undefined, p.cookie))).toBe('school.errNoPending');
  });

  it('checks the picture and the number on the server, and stores nothing when it refuses', async () => {
    const p = await person();
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG);
    expect(await codeOf(await upload(p.cookie, { body: big }))).toBe('school.errImageTooLarge');
    expect(await codeOf(await upload(p.cookie, { body: new TextEncoder().encode('<svg/>') }))).toBe('school.errImageType');
    expect(await codeOf(await upload(p.cookie, { number: '!' }))).toBe('school.errInvalidStudentNumber');
    await stale();
    expect(await codeOf(await upload(p.cookie))).toBe('auth.errRecentSignInRequired');
    expect(await objects(p.id)).toBe(0);
  });

  it('takes an image body on this one path only, and never from another site', async () => {
    const p = await person();
    expect((await upload(p.cookie, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect((await upload(p.cookie, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect((await upload(p.cookie, { type: 'text/plain' })).status).toBe(415);
    const other = await app.request(
      `${API}/me/school/email`,
      { method: 'POST', body: PNG, headers: { Cookie: p.cookie, 'Content-Type': 'image/png' } },
      env,
    );
    expect(other.status).toBe(415);
  });
});
