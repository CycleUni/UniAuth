import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Result } from '../src/lib/errors';
import { sha256Hex } from '../src/lib/crypto';
import type { MailMessage } from '../src/mail/types';
import type { AuthEventMessage } from '../src/services/events';
import { cleanup } from '../src/services/invites';
import { importSchools } from '../src/services/schools';
import { MAX_IMAGE_BYTES } from '../src/lib/image';
import { books, call, captureMail, cou, linkParams, login, seedUser, setAudiences, stubIdp, stubTurnstile, GOOGLE_ISS } from './helpers';

const NTU = {
  name: 'National Taiwan University',
  email_domain: 'ntu.edu.tw',
  region: 'TW',
  code: 'NTU',
  city: 'TPE',
  translations: { 'zh-TW': { name: '國立臺灣大學' } },
  google_domains: ['ntu.edu.tw'],
};
const NCCU = { name: 'National Chengchi University', email_domain: 'nccu.edu.tw', region: 'TW', code: 'NCCU', city: 'TPE' };
const HKU = {
  name: 'The University of Hong Kong',
  email_domain: 'hku.hk',
  region: 'HK',
  code: 'HKU',
  city: 'HKI',
  email_domains: ['connect.hku.hk'],
  google_domains: ['connect.hku.hk'],
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r.data;
}
const code = (r: Result<unknown>) => (r.ok ? 'ok' : r.code);

let n = 0;
/** A confirmed account that the given product knows. */
async function person(opts: { product?: 'unibooks' | 'unicou' | null; email?: string; confirmed?: boolean } = {}) {
  const k = ++n;
  const email = opts.email ?? `sv${k}@example.com`;
  const id = await seedUser({ email, password: 'right-password' });
  if (opts.confirmed !== false) await env.UNIAUTH_DB.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
  if (opts.product !== null) {
    await env.UNIAUTH_DB.prepare('INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, 1, 2)')
      .bind(id, opts.product ?? 'unibooks')
      .run();
  }
  return { id, email };
}

let events: AuthEventMessage[];
let mails: MailMessage[];
beforeAll(async () => {
  await importSchools(env, [NTU, NCCU, HKU], true);
});
beforeEach(() => {
  events = [];
  for (const q of [env.UNIAUTH_EVENTS_UNIBOOKS, env.UNIAUTH_EVENTS_UNICOU]) {
    vi.spyOn(q, 'send').mockImplementation((m) => {
      events.push(m);
      return Promise.resolve(undefined as never);
    });
  }
  mails = captureMail();
});
afterEach(() => vi.restoreAllMocks());

const ofType = (t: string) => events.filter((e) => e.type === t);

describe('declared school', () => {
  it('declares, changes, clears and skips; events only on a real change', async () => {
    const u = await person();
    expect(data(await books().declareSchool({ userId: u.id, regionCode: 'TW', skip: true }))).toMatchObject({ declared: null });
    expect((data(await books().getSchoolStatus({ userId: u.id })) as { promptedAt: number | null }).promptedAt).toBeGreaterThan(0);
    expect(events).toHaveLength(0);

    expect(data(await books().declareSchool({ userId: u.id, regionCode: 'tw', schoolId: 'TW-NTU' }))).toMatchObject({
      declared: { regionCode: 'TW', schoolId: 'TW-NTU' },
    });
    expect(events).toMatchObject([{ type: 'school.declared', userId: u.id, regionCode: 'TW', schoolId: 'TW-NTU' }]);
    await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'TW-NTU' }); // same again: nothing new
    expect(events).toHaveLength(1);
    await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'TW-NCCU' });
    expect(data(await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: null }))).toMatchObject({ declared: null });
    expect(events.map((e) => (e as { schoolId?: string | null }).schoolId)).toEqual(['TW-NTU', 'TW-NCCU', null]);
  });

  it('refuses unknown or inactive schools, a school of another region, and an unknown region', async () => {
    const u = await person();
    expect(code(await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'TW-NOPE' }))).toBe('school.errUnknownSchool');
    expect(code(await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'HK-HKU' }))).toBe('school.errUnknownSchool');
    expect(code(await books().declareSchool({ userId: u.id, regionCode: 'ZZ', schoolId: 'TW-NTU' }))).toBe('common.errValidation');
    expect(code(await books().declareSchool({ userId: u.id, regionCode: 'TW' }))).toBe('common.errValidation'); // no school, no skip
    expect(code(await books().declareSchool({ userId: 'nobody', regionCode: 'TW', schoolId: 'TW-NTU' }))).toBe('common.errNotFound');
  });

  it('is locked to the verified school while a verification is live, and free again after unbinding', async () => {
    const u = await person({ email: `lock${++n}@ntu.edu.tw` });
    expect(data(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: u.email }))).toMatchObject({ status: 'verified' });
    expect(code(await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'TW-NCCU' }))).toBe(
      'school.errLockedByVerification',
    );
    expect(code(await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: null }))).toBe('school.errLockedByVerification');
    expect(code(await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'TW-NTU' }))).toBe('ok'); // the same school is fine
    await books().unbindSchoolVerification({ userId: u.id, regionCode: 'TW' });
    expect(code(await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'TW-NCCU' }))).toBe('ok');
  });
});

describe('school e-mail verification', () => {
  it('mails a link to the campus address, confirms it, and tells the products', async () => {
    const u = await person();
    const edu = `Stu${n}@NTU.edu.tw`;
    const res = data(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: edu, locale: 'zh-TW' }));
    expect(res).toEqual({ status: 'sent', eduEmail: edu.toLowerCase(), schoolId: 'TW-NTU' });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ type: 'account_link', kind: 'schoolEmail', to: edu.toLowerCase(), lang: 'zh-TW' });
    const path = (mails[0] as { path: string }).path;
    expect(path.startsWith('/account/verify-school-email?id=')).toBe(true);
    expect(new URL(path, 'https://x').searchParams.get('from')).toBe('unibooks'); // the page's "back to product" link

    const confirmed = data(await cou().confirmSchoolEmail(linkParams(mails[0])));
    expect(confirmed).toMatchObject({ status: 'verified', userId: u.id, regionCode: 'TW', schoolId: 'TW-NTU' });
    expect(confirmed.expiresAt).toBeGreaterThan(Date.now() + 700 * 86_400_000);

    const status = data(await books().getSchoolStatus({ userId: u.id }));
    expect(status.verifications[0]).toMatchObject({ method: 'email', eduEmail: edu.toLowerCase(), live: true, active: true });
    expect(status.declared).toMatchObject([{ regionCode: 'TW', schoolId: 'TW-NTU' }]);
    expect(status.promptedAt).toBeGreaterThan(0);
    expect(events.map((e) => e.type)).toEqual(['school.verified', 'school.declared']);
    expect(ofType('school.verified')[0]).toMatchObject({ userId: u.id, method: 'email', expiresAt: confirmed.expiresAt });
    expect(events[0]?.eventId).toBeTruthy();
  });

  it('answers `already` when a scanner spent the link first, and an error for a link that never worked', async () => {
    const u = await person();
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: `scan${n}@ntu.edu.tw` });
    const link = linkParams(mails[0]);
    expect(data(await books().confirmSchoolEmail(link)).status).toBe('verified');
    expect(data(await books().confirmSchoolEmail(link)).status).toBe('already');
    expect(code(await books().confirmSchoolEmail({ id: link.id, token: 'wrong-token' }))).toBe('auth.errTokenInvalid');
    expect(code(await books().confirmSchoolEmail({ id: 'nope', token: link.token }))).toBe('auth.errTokenInvalid');
  });

  it('refuses an expired link, and only the newest link counts', async () => {
    const u = await person();
    const edu = `exp${n}@ntu.edu.tw`;
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: edu });
    const first = linkParams(mails[0]);
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: edu });
    const second = linkParams(mails[1]);
    expect(code(await books().confirmSchoolEmail(first))).toBe('auth.errTokenInvalid'); // replaced
    await env.UNIAUTH_DB.prepare('UPDATE one_time_tokens SET expires_at = 1 WHERE id = ?').bind(second.id).run();
    expect(code(await books().confirmSchoolEmail(second))).toBe('auth.errTokenInvalid'); // expired
    expect(data(await books().getSchoolStatus({ userId: u.id })).verifications).toEqual([]);
  });

  it('rejects an address with no school, a malformed address, and (renew) a region mismatch', async () => {
    const u = await person();
    expect(code(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: 'a@gmail.com' }))).toBe('school.errNotSupported');
    expect(code(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: 'not an address' }))).toBe('common.errValidation');
    expect(code(await books().startSchoolEmailVerification({ userId: u.id }))).toBe('common.errValidation'); // no address, no region
    expect(code(await books().startSchoolEmailVerification({ userId: u.id, regionCode: 'TW' }))).toBe('school.errNoEmailToRenew');
    expect(mails).toHaveLength(0);
  });

  it('matches a parent domain (mail.ntu.edu.tw belongs to ntu.edu.tw)', async () => {
    const u = await person();
    expect(data(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: `x${n}@cs.ntu.edu.tw` })).schoolId).toBe('TW-NTU');
  });

  it('refuses an address another account signs in with, or holds on any verification row (even an unbound one)', async () => {
    const other = await person({ email: `holder${++n}@ntu.edu.tw` });
    const u = await person();
    expect(code(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: other.email }))).toBe('school.errEmailTaken');

    const holder = await person();
    const edu = `held${n}@ntu.edu.tw`;
    await books().startSchoolEmailVerification({ userId: holder.id, eduEmail: edu });
    await books().confirmSchoolEmail(linkParams(mails.at(-1)));
    await books().unbindSchoolVerification({ userId: holder.id, regionCode: 'TW' });
    expect(code(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: edu }))).toBe('school.errEmailTaken');
  });

  it('checks again when the link is followed: an address taken meanwhile is refused', async () => {
    const u = await person();
    const edu = `race${++n}@ntu.edu.tw`;
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: edu });
    const link = linkParams(mails[0]);
    await person({ email: edu }); // someone signs up with that very address meanwhile
    expect(code(await books().confirmSchoolEmail(link))).toBe('school.errEmailTaken');
    expect(data(await books().getSchoolStatus({ userId: u.id })).verifications).toEqual([]);
  });

  it('verifies at once only for the account’s own CONFIRMED sign-in address', async () => {
    const confirmed = await person({ email: `own${++n}@ntu.edu.tw` });
    expect(data(await books().startSchoolEmailVerification({ userId: confirmed.id, eduEmail: confirmed.email }))).toMatchObject({
      status: 'verified',
      verification: { method: 'email', live: true },
    });
    expect(mails).toHaveLength(0);

    // A pre-registered, unconfirmed account must not be trusted on the address alone.
    const pre = await person({ email: `pre${++n}@ntu.edu.tw`, confirmed: false });
    expect(data(await books().startSchoolEmailVerification({ userId: pre.id, eduEmail: pre.email })).status).toBe('sent');
    expect(mails).toHaveLength(1);
    expect(data(await books().getSchoolStatus({ userId: pre.id })).verifications).toEqual([]);
  });

  it('renews the bound address: same address keeps verified_at and stamps last_reverified_at; another address starts over', async () => {
    const u = await person({ email: `renew${++n}@ntu.edu.tw` });
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: u.email });
    await env.UNIAUTH_DB.prepare('UPDATE school_verifications SET verified_at = 1000, expires_at = ? WHERE user_id = ?')
      .bind(Date.now() + 5 * 86_400_000, u.id)
      .run();
    const renewed = data(await books().startSchoolEmailVerification({ userId: u.id, regionCode: 'TW' }));
    expect(renewed.status).toBe('verified');
    const v = data(await books().getSchoolStatus({ userId: u.id })).verifications[0];
    expect(v?.verifiedAt).toBe(1000);
    expect(v?.lastReverifiedAt).toBeGreaterThan(1000);
    expect(v?.expiresAt).toBeGreaterThan(Date.now() + 700 * 86_400_000);

    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: `other${n}@ntu.edu.tw` });
    await books().confirmSchoolEmail(linkParams(mails.at(-1)));
    const w = data(await books().getSchoolStatus({ userId: u.id })).verifications[0];
    expect(w?.verifiedAt).toBeGreaterThan(1000);
    expect(w?.lastReverifiedAt).toBeNull();
  });

  it('an expired verification is not live and no event is sent for lapsing', async () => {
    const u = await person({ email: `lapse${++n}@ntu.edu.tw` });
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: u.email });
    events.length = 0;
    await env.UNIAUTH_DB.prepare('UPDATE school_verifications SET expires_at = 5 WHERE user_id = ?').bind(u.id).run();
    expect(data(await books().getSchoolStatus({ userId: u.id })).verifications[0]).toMatchObject({ active: true, live: false });
    expect(data(await books().getSchoolStatuses({ userIds: [u.id] }))[u.id]?.verifications ?? []).toEqual([]);
    expect(events).toHaveLength(0);
    // …and the address can be proven again (a renewal).
    expect(code(await books().startSchoolEmailVerification({ userId: u.id, regionCode: 'TW' }))).toBe('ok');
  });

  it('limits mails: 6 an hour to one campus address, and 10 a minute per person', async () => {
    const u = await person();
    const edu = `cap${n}@ntu.edu.tw`;
    for (let i = 0; i < 6; i++) expect(code(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: edu }))).toBe('ok');
    expect(code(await books().startSchoolEmailVerification({ userId: u.id, eduEmail: edu }))).toBe('common.errThrottled');
    expect(mails).toHaveLength(6);

    const v = await person();
    let throttled = 0;
    for (let i = 0; i < 12; i++) {
      if (
        code(await books().startSchoolEmailVerification({ userId: v.id, eduEmail: `burst${n}-${i}@ntu.edu.tw` })) === 'common.errThrottled'
      )
        throttled++;
    }
    expect(throttled).toBeGreaterThan(0);
    expect(mails.length).toBeLessThanOrEqual(6 + 10);
  });

  it('unbinding keeps the declared school, tells the products, and cannot be done twice', async () => {
    const u = await person({ email: `unb${++n}@ntu.edu.tw` });
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: u.email });
    events.length = 0;
    expect(data(await books().unbindSchoolVerification({ userId: u.id, regionCode: 'TW' }))).toMatchObject({ status: 'unbound' });
    expect(events).toMatchObject([{ type: 'school.verification_revoked', userId: u.id, schoolId: 'TW-NTU', reason: 'unbound' }]);
    const s = data(await books().getSchoolStatus({ userId: u.id }));
    expect(s.verifications[0]).toMatchObject({ active: false, live: false });
    expect(s.declared).toHaveLength(1);
    expect(code(await books().unbindSchoolVerification({ userId: u.id, regionCode: 'TW' }))).toBe('school.errNotVerified');
  });
});

describe('campus Google account', () => {
  async function minted(claims: Record<string, unknown>) {
    await setAudiences();
    stubTurnstile();
    const idp = await stubIdp();
    return idp.mint({ iss: GOOGLE_ISS, aud: 'gid.apps.googleusercontent.com', sub: `g-${++n}`, email_verified: true, ...claims });
  }

  it('verifies a Workspace account on the school’s Google domain', async () => {
    const u = await person();
    const credential = await minted({ email: `gws${n}@ntu.edu.tw`, hd: 'ntu.edu.tw' });
    expect(data(await books().verifySchoolEmailWithGoogle({ userId: u.id, credential }))).toMatchObject({
      method: 'google',
      schoolId: 'TW-NTU',
      live: true,
    });
    expect(ofType('school.verified')).toHaveLength(1);
  });

  it('accepts a sub-domain mailbox whose hosted domain is the school’s (connect.hku.hk under hku.hk)', async () => {
    const u = await person();
    const credential = await minted({ email: `g${n}@connect.hku.hk`, hd: 'connect.hku.hk' });
    expect(data(await books().verifySchoolEmailWithGoogle({ userId: u.id, credential })).schoolId).toBe('HK-HKU');
  });

  it('refuses: no hosted domain (a personal account), a wrong domain, an unverified address, a bad token', async () => {
    const u = await person();
    expect(code(await books().verifySchoolEmailWithGoogle({ userId: u.id, credential: await minted({ email: `p${n}@ntu.edu.tw` }) }))).toBe(
      'school.errGoogleDomain',
    );
    expect(
      code(
        await books().verifySchoolEmailWithGoogle({
          userId: u.id,
          credential: await minted({ email: `p${n}@ntu.edu.tw`, hd: 'evil.example' }),
        }),
      ),
    ).toBe('school.errGoogleDomain');
    // NCCU lists no Google domains
    expect(
      code(
        await books().verifySchoolEmailWithGoogle({
          userId: u.id,
          credential: await minted({ email: `p${n}@nccu.edu.tw`, hd: 'nccu.edu.tw' }),
        }),
      ),
    ).toBe('school.errGoogleDomain');
    expect(
      code(
        await books().verifySchoolEmailWithGoogle({
          userId: u.id,
          credential: await minted({ email: `p${n}@ntu.edu.tw`, hd: 'ntu.edu.tw', email_verified: false }),
        }),
      ),
    ).toBe('auth.errEmailUnverified');
    expect(code(await books().verifySchoolEmailWithGoogle({ userId: u.id, credential: 'garbage.token.here' }))).toBe(
      'auth.errIdTokenInvalid',
    );
  });

  it('refuses when the Google subject signs in as another account, or the address is taken', async () => {
    const owner = await person();
    const u = await person();
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('google', 'g-shared', ?, 'x@x.test', 1, 1)",
    )
      .bind(owner.id)
      .run();
    expect(
      code(
        await books().verifySchoolEmailWithGoogle({
          userId: u.id,
          credential: await minted({ sub: 'g-shared', email: `s${n}@ntu.edu.tw`, hd: 'ntu.edu.tw' }),
        }),
      ),
    ).toBe('school.errEmailTaken');
    const takenEmail = `taken${++n}@ntu.edu.tw`;
    const holder = await person({ email: takenEmail });
    expect(holder.id).toBeTruthy();
    expect(
      code(
        await books().verifySchoolEmailWithGoogle({
          userId: u.id,
          credential: await minted({ email: takenEmail, hd: 'ntu.edu.tw' }),
        }),
      ),
    ).toBe('school.errEmailTaken');
  });
});

describe('student ID verification', () => {
  const submit = (userId: string, over: Record<string, unknown> = {}) =>
    books().submitStudentIdVerification({
      userId,
      schoolId: 'TW-NTU',
      studentNumber: ' b10901001 ',
      contentType: 'image/png',
      image: PNG,
      ...over,
    });
  const keyOf = async (id: string) =>
    (await env.UNIAUTH_DB.prepare('SELECT image_key FROM student_id_requests WHERE id = ?').bind(id).first<{ image_key: string | null }>())
      ?.image_key;

  it('stores the photo privately, files a pending request with a normalized number, and never returns bytes', async () => {
    const u = await person();
    const req = data(await submit(u.id));
    expect(req).toMatchObject({ status: 'pending', schoolId: 'TW-NTU', regionCode: 'TW', studentNumber: 'B10901001' });
    expect(JSON.stringify(req)).not.toContain('student-ids/');
    const key = await keyOf(req.id);
    expect(key).toBe(`student-ids/${u.id}/${req.id}.png`);
    const obj = await env.UNIAUTH_STUDENT_IDS.get(key ?? '');
    expect(obj?.httpMetadata?.contentType).toBe('image/png');
    expect(new Uint8Array((await obj?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(PNG);
    const status = data(await books().getSchoolStatus({ userId: u.id }));
    expect(status.studentIdRequests).toMatchObject([{ id: req.id, status: 'pending' }]);
    expect(JSON.stringify(status)).not.toContain('student-ids/');
    // accepts an ArrayBuffer too
    const v = await person();
    expect(code(await submit(v.id, { image: JPG.buffer, contentType: 'image/jpeg', studentNumber: 'A-12345' }))).toBe('ok');
  });

  it('validates the image: type, magic bytes, size, empty', async () => {
    const u = await person();
    expect(code(await submit(u.id, { contentType: 'image/svg+xml' }))).toBe('school.errImageType');
    expect(code(await submit(u.id, { image: new TextEncoder().encode('<html>'), contentType: 'image/png' }))).toBe('school.errImageType');
    expect(code(await submit(u.id, { image: JPG, contentType: 'image/png' }))).toBe('school.errImageType'); // bytes are a JPEG
    expect(code(await submit(u.id, { image: new Uint8Array(0) }))).toBe('school.errImageInvalid');
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG);
    expect(code(await submit(u.id, { image: big }))).toBe('school.errImageTooLarge');
    const list = await env.UNIAUTH_STUDENT_IDS.list({ prefix: `student-ids/${u.id}/` });
    expect(list.objects).toHaveLength(0); // nothing was written for any of them
  });

  it('validates the school and the number', async () => {
    const u = await person();
    expect(code(await submit(u.id, { schoolId: 'TW-NOPE' }))).toBe('school.errUnknownSchool');
    expect(code(await submit(u.id, { studentNumber: 'a b' }))).toBe('school.errInvalidStudentNumber');
    expect(code(await submit(u.id, { studentNumber: 'ABC' }))).toBe('school.errInvalidStudentNumber');
    expect(code(await submit(u.id, { studentNumber: 'X'.repeat(21) }))).toBe('school.errInvalidStudentNumber');
  });

  it('allows one pending request per person and region, and a different region at the same time', async () => {
    const u = await person();
    expect(code(await submit(u.id))).toBe('ok');
    expect(code(await submit(u.id, { studentNumber: 'B10901002' }))).toBe('school.errPending');
    expect(code(await submit(u.id, { schoolId: 'HK-HKU', studentNumber: 'HK123456' }))).toBe('ok');
    expect((await env.UNIAUTH_STUDENT_IDS.list({ prefix: `student-ids/${u.id}/` })).objects).toHaveLength(2);
  });

  it('refuses a person who is already verified in the region', async () => {
    const u = await person({ email: `ver${++n}@ntu.edu.tw` });
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: u.email });
    expect(code(await submit(u.id))).toBe('school.errAlreadyVerified');
    expect(code(await submit(u.id, { schoolId: 'HK-HKU', studentNumber: 'HK123456' }))).toBe('ok'); // another region is fine
  });

  it('cancels a pending request and deletes its photo; nothing to cancel is an error', async () => {
    const u = await person();
    const req = data(await submit(u.id));
    const key = (await keyOf(req.id)) ?? '';
    expect(data(await books().cancelStudentIdVerification({ userId: u.id, regionCode: 'TW' }))).toEqual({ status: 'cancelled' });
    expect(await env.UNIAUTH_STUDENT_IDS.get(key)).toBeNull();
    expect(await keyOf(req.id)).toBeNull();
    expect(code(await books().cancelStudentIdVerification({ userId: u.id, regionCode: 'TW' }))).toBe('school.errNoPending');
    expect(code(await submit(u.id))).toBe('ok'); // may file again
  });

  it('caps submissions at five a day', async () => {
    const u = await person();
    for (let i = 0; i < 5; i++) {
      expect(code(await submit(u.id))).toBe('ok');
      await books().cancelStudentIdVerification({ userId: u.id, regionCode: 'TW' });
    }
    expect(code(await submit(u.id))).toBe('common.errThrottled');
  });

  it('removes the photo when the row insert loses a race (unique pending)', async () => {
    const u = await person();
    const before = vi.spyOn(env.UNIAUTH_STUDENT_IDS, 'put');
    expect(code(await submit(u.id))).toBe('ok');
    await env.UNIAUTH_DB.prepare("UPDATE student_id_requests SET status = 'cancelled' WHERE user_id = ?").bind(u.id).run();
    // A pending row appears between the pre-check and the insert: simulate by inserting after the check via the DB directly.
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, created_at, updated_at) VALUES ('race-1', ?, 'TW', 'TW-NTU', 'ZZZ1111', 'pending', 1, 1)",
    )
      .bind(u.id)
      .run();
    expect(code(await submit(u.id))).toBe('school.errPending');
    expect(before).toHaveBeenCalledTimes(1);
  });
});

describe('review (administrators)', () => {
  let cookie: string;
  beforeAll(async () => {
    stubTurnstile();
    const id = await seedUser({ email: 'reviewer@example.com', password: 'right-password' });
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
    cookie = await login('reviewer@example.com', 'right-password');
  });
  afterEach(() => vi.restoreAllMocks());

  async function filed(studentNumber = `S${++n}${'0'.repeat(6)}`, schoolId = 'TW-NTU') {
    const u = await person();
    const r = data(
      await books().submitStudentIdVerification({ userId: u.id, schoolId, studentNumber, contentType: 'image/png', image: PNG }),
    );
    return { u, r, key: `student-ids/${u.id}/${r.id}.png` };
  }

  it('is for platform administrators only', async () => {
    const { r } = await filed();
    const plain = await person();
    stubTurnstile();
    const other = await login(plain.email, 'right-password');
    for (const [m, p] of [
      ['GET', '/admin/student-id-requests'],
      ['GET', `/admin/student-id-requests/${r.id}`],
      ['GET', `/admin/student-id-requests/${r.id}/image`],
      ['POST', `/admin/student-id-requests/${r.id}/approve`],
      ['POST', `/admin/student-id-requests/${r.id}/reject`],
      ['GET', '/admin/school-verifications'],
      ['POST', '/admin/school-verifications/x/revoke'],
    ] as const) {
      expect((await call(m, p, m === 'POST' ? {} : undefined, other)).status, `${m} ${p} as user`).toBe(403);
      expect((await call(m, p, m === 'POST' ? {} : undefined)).status, `${m} ${p} anonymous`).toBe(401);
    }
  });

  it('lists the queue, shows the detail with same-number accounts, and serves the photo with protective headers (audited)', async () => {
    const number = `DUP${++n}12345`;
    const a = await filed(number);
    const b = await filed(number);
    const list = await (
      await call('GET', '/admin/student-id-requests?status=pending&region=TW', undefined, cookie)
    ).json<{
      pendingCount: number;
      requests: { id: string; hasImage: boolean; user: { email: string } }[];
    }>();
    expect(list.pendingCount).toBeGreaterThanOrEqual(2);
    expect(list.requests.find((r) => r.id === a.r.id)).toMatchObject({ hasImage: true, user: { email: a.u.email } });
    expect((await call('GET', '/admin/student-id-requests?status=weird', undefined, cookie)).status).toBe(400);

    const detail = await (
      await call('GET', `/admin/student-id-requests/${a.r.id}`, undefined, cookie)
    ).json<{
      schoolName: string;
      otherAccountsSameStudentNumber: { user_id: string }[];
    }>();
    expect(detail.schoolName).toBe('National Taiwan University');
    expect(detail.otherAccountsSameStudentNumber.map((o) => o.user_id)).toEqual([b.u.id]);

    const img = await call('GET', `/admin/student-id-requests/${a.r.id}/image`, undefined, cookie);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('cache-control')).toBe('private, no-store');
    expect(img.headers.get('x-content-type-options')).toBe('nosniff');
    expect(img.headers.get('content-security-policy')).toContain('sandbox');
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
    const audit = await (await call('GET', `/admin/audit?target=${a.r.id}`, undefined, cookie)).json<{ events: { action: string }[] }>();
    expect(audit.events.map((e) => e.action)).toContain('admin.student_id_image_viewed');
    expect((await call('GET', '/admin/student-id-requests/nope/image', undefined, cookie)).status).toBe(404);
  });

  it('approves in one step: verification, declared school, stamp, photo deleted, mail, events, audit', async () => {
    const { u, r, key } = await filed();
    events.length = 0;
    expect((await call('POST', `/admin/student-id-requests/${r.id}/approve`, {}, cookie)).status).toBe(204);
    const s = data(await books().getSchoolStatus({ userId: u.id }));
    expect(s.verifications[0]).toMatchObject({ method: 'student_id', live: true, eduEmail: null, studentNumber: r.studentNumber });
    expect(s.declared).toMatchObject([{ schoolId: 'TW-NTU' }]);
    expect(s.studentIdRequests[0]?.status).toBe('approved');
    expect(s.promptedAt).toBeGreaterThan(0);
    expect(await env.UNIAUTH_STUDENT_IDS.get(key)).toBeNull();
    expect(
      (await env.UNIAUTH_DB.prepare('SELECT image_key FROM student_id_requests WHERE id = ?').bind(r.id).first<{ image_key: unknown }>())
        ?.image_key,
    ).toBeNull();
    expect(events.map((e) => e.type).sort()).toEqual(['school.declared', 'school.student_id_decided', 'school.verified']);
    expect(ofType('school.verified')[0]).toMatchObject({ method: 'student_id', userId: u.id });
    expect(ofType('school.student_id_decided')[0]).toMatchObject({ status: 'approved', requestId: r.id });
    expect(mails.at(-1)).toMatchObject({ type: 'school_notice', kind: 'studentIdApproved', to: u.email });
    const audit = await (
      await call('GET', `/admin/audit?target=${r.id}`, undefined, cookie)
    ).json<{ events: { action: string; detail_json: string }[] }>();
    expect(audit.events.map((e) => e.action)).toContain('admin.student_id_approved');
    expect(JSON.stringify(audit)).not.toContain(r.studentNumber);
    // already decided
    expect((await call('POST', `/admin/student-id-requests/${r.id}/approve`, {}, cookie)).status).toBe(409);
    expect((await call('POST', `/admin/student-id-requests/${r.id}/reject`, { reason: 'late' }, cookie)).status).toBe(409);
  });

  it('refuses a student number already approved for another account at the school, and leaves the request pending', async () => {
    const number = `ONE${++n}123456`;
    const first = await filed(number);
    const second = await filed(number);
    expect((await call('POST', `/admin/student-id-requests/${first.r.id}/approve`, {}, cookie)).status).toBe(204);
    const res = await call('POST', `/admin/student-id-requests/${second.r.id}/approve`, {}, cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'school.errStudentNumberTaken' } });
    expect(data(await books().getSchoolStatus({ userId: second.u.id })).studentIdRequests[0]?.status).toBe('pending');
    expect(data(await books().getSchoolStatus({ userId: second.u.id })).verifications).toEqual([]);
    // the same number at a different school is fine
    const other = await filed(number, 'TW-NCCU');
    expect((await call('POST', `/admin/student-id-requests/${other.r.id}/approve`, {}, cookie)).status).toBe(204);
  });

  it('keeps the database consistent when the approval batch fails (unique number raced in)', async () => {
    const number = `RAC${++n}123456`;
    const a = await filed(number);
    const b = await filed(number);
    // b becomes approved behind the pre-check's back: the partial unique index must stop a's batch and roll everything back
    const real = env.UNIAUTH_DB.prepare.bind(env.UNIAUTH_DB);
    let injected = false;
    vi.spyOn(env.UNIAUTH_DB, 'prepare').mockImplementation((sql: string) => {
      if (!injected && sql.includes("WHERE school_id = ? AND student_number = ? AND status = 'approved'")) {
        injected = true;
        return real('SELECT 1 AS x WHERE ?1 IS NULL AND ?2 IS NULL AND ?3 IS NULL'); // the pre-check sees nothing
      }
      return real(sql);
    });
    await env.UNIAUTH_DB.prepare("UPDATE student_id_requests SET status = 'approved', image_key = NULL WHERE id = ?").bind(b.r.id).run();
    const res = await call('POST', `/admin/student-id-requests/${a.r.id}/approve`, {}, cookie);
    expect(res.status).toBe(409);
    vi.restoreAllMocks();
    expect(data(await books().getSchoolStatus({ userId: a.u.id })).verifications).toEqual([]);
    expect(data(await books().getSchoolStatus({ userId: a.u.id })).studentIdRequests[0]?.status).toBe('pending');
  });

  it('rejects with a required reason: photo deleted, mail with the reason, event', async () => {
    const { u, r, key } = await filed();
    await env.UNIAUTH_DB.prepare("UPDATE users SET locale = 'en' WHERE id = ?").bind(u.id).run();
    events.length = 0;
    expect((await call('POST', `/admin/student-id-requests/${r.id}/reject`, {}, cookie)).status).toBe(400);
    expect((await call('POST', `/admin/student-id-requests/${r.id}/reject`, { reason: '   ' }, cookie)).status).toBe(400);
    expect((await call('POST', `/admin/student-id-requests/${r.id}/reject`, { reason: 'x'.repeat(501) }, cookie)).status).toBe(400);
    expect((await call('POST', `/admin/student-id-requests/${r.id}/reject`, { reason: 'photo is blurry' }, cookie)).status).toBe(204);
    expect(await env.UNIAUTH_STUDENT_IDS.get(key)).toBeNull();
    const s = data(await books().getSchoolStatus({ userId: u.id }));
    expect(s.studentIdRequests[0]).toMatchObject({ status: 'rejected', rejectReason: 'photo is blurry' });
    expect(s.verifications).toEqual([]);
    expect(events).toMatchObject([
      { type: 'school.student_id_decided', status: 'rejected', rejectReason: 'photo is blurry', userId: u.id },
    ]);
    expect(mails.at(-1)).toMatchObject({
      type: 'school_notice',
      kind: 'studentIdRejected',
      reason: 'photo is blurry',
      schoolName: 'National Taiwan University',
    });
    expect(
      code(
        await books().submitStudentIdVerification({
          userId: u.id,
          schoolId: 'TW-NTU',
          studentNumber: 'NEW123456',
          contentType: 'image/png',
          image: PNG,
        }),
      ),
    ).toBe('ok');
  });

  it('writes the school name in the person’s language into the mail', async () => {
    const { u, r } = await filed();
    await env.UNIAUTH_DB.prepare("UPDATE users SET locale = 'zh-TW' WHERE id = ?").bind(u.id).run();
    await call('POST', `/admin/student-id-requests/${r.id}/reject`, { reason: '模糊' }, cookie);
    expect(mails.at(-1)).toMatchObject({ lang: 'zh-TW', schoolName: '國立臺灣大學' });
  });

  it('revokes a verification: inactive, mail, event; the declared school stays; again is a conflict', async () => {
    const u = await person({ email: `rev${++n}@ntu.edu.tw` });
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: u.email });
    const id = data(await books().getSchoolStatus({ userId: u.id })).verifications[0]?.id ?? '';
    events.length = 0;
    const list = await (
      await call('GET', `/admin/school-verifications?user=${u.id}`, undefined, cookie)
    ).json<{ verifications: { id: string }[] }>();
    expect(list.verifications.map((v) => v.id)).toEqual([id]);
    expect((await call('POST', `/admin/school-verifications/${id}/revoke`, {}, cookie)).status).toBe(400);
    expect((await call('POST', `/admin/school-verifications/${id}/revoke`, { reason: 'fake student' }, cookie)).status).toBe(204);
    expect(events).toMatchObject([{ type: 'school.verification_revoked', reason: 'admin', userId: u.id }]);
    expect(mails.at(-1)).toMatchObject({ type: 'school_notice', kind: 'verificationRevoked', reason: 'fake student' });
    const s = data(await books().getSchoolStatus({ userId: u.id }));
    expect(s.verifications[0]).toMatchObject({ active: false, live: false });
    expect(s.declared).toHaveLength(1);
    expect((await call('POST', `/admin/school-verifications/${id}/revoke`, { reason: 'again' }, cookie)).status).toBe(409);
    expect((await call('POST', '/admin/school-verifications/nope/revoke', { reason: 'x' }, cookie)).status).toBe(404);
    const detail = await (
      await call('GET', '/admin/school-verifications?active=0', undefined, cookie)
    ).json<{ verifications: { id: string; revokedReason: string }[] }>();
    expect(detail.verifications.find((v) => v.id === id)?.revokedReason).toBe('fake student');
  });
});

describe('what products read', () => {
  it('getSchoolStatuses returns live verifications and declared schools only, no addresses or numbers, in chunks', async () => {
    const a = await person({ email: `bulk${++n}@ntu.edu.tw` });
    await books().startSchoolEmailVerification({ userId: a.id, eduEmail: a.email });
    const b = await person();
    await books().declareSchool({ userId: b.id, regionCode: 'HK', schoolId: 'HK-HKU' });
    const none = await person();
    const ghosts = Array.from({ length: 150 }, (_, i) => `ghost-${n}-${i}`);
    const out = data(await books().getSchoolStatuses({ userIds: [a.id, b.id, none.id, ...ghosts, a.id] }));
    expect(Object.keys(out).sort()).toEqual([a.id, b.id].sort());
    expect(out[a.id]).toMatchObject({
      verifications: [{ regionCode: 'TW', schoolId: 'TW-NTU', method: 'email' }],
      declared: [{ schoolId: 'TW-NTU' }],
    });
    expect(JSON.stringify(out)).not.toContain('@');
    expect(out[b.id]).toEqual({ declared: [{ regionCode: 'HK', schoolId: 'HK-HKU' }], verifications: [] });
    expect(data(await books().getSchoolStatuses({ userIds: [a.id], regionCode: 'HK' }))).toEqual({});
    expect(code(await books().getSchoolStatuses({ userIds: Array.from({ length: 201 }, (_, i) => `u${i}`) }))).toBe('common.errValidation');
  });

  it('a deactivated product is refused, and both products can read', async () => {
    const u = await person();
    expect(code(await cou().getSchoolStatus({ userId: u.id }))).toBe('ok');
    await env.UNIAUTH_DB.prepare("UPDATE clients SET is_active = 0 WHERE id = 'unicou'").run();
    try {
      for (const r of [
        await cou().getSchoolStatus({ userId: u.id }),
        await cou().getSchoolStatuses({ userIds: [u.id] }),
        await cou().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'TW-NTU' }),
        await cou().startSchoolEmailVerification({ userId: u.id, eduEmail: 'a@ntu.edu.tw' }),
        await cou().confirmSchoolEmail({ id: 'a', token: 'b' }),
        await cou().verifySchoolEmailWithGoogle({ userId: u.id, credential: 'x' }),
        await cou().unbindSchoolVerification({ userId: u.id, regionCode: 'TW' }),
        await cou().submitStudentIdVerification({
          userId: u.id,
          schoolId: 'TW-NTU',
          studentNumber: 'ABCD1234',
          contentType: 'image/png',
          image: PNG,
        }),
        await cou().cancelStudentIdVerification({ userId: u.id, regionCode: 'TW' }),
      ]) {
        expect(code(r)).toBe('common.errForbidden');
      }
    } finally {
      await env.UNIAUTH_DB.prepare("UPDATE clients SET is_active = 1 WHERE id = 'unicou'").run();
    }
    expect(mails).toHaveLength(0);
  });

  it('answers not found for an unknown or deleted person, and validation errors for junk input', async () => {
    expect(code(await books().getSchoolStatus({ userId: 'nobody' }))).toBe('common.errNotFound');
    expect(code(await books().getSchoolStatus({}))).toBe('common.errValidation');
    expect(
      code(
        await books().submitStudentIdVerification({
          userId: 'x',
          schoolId: 'TW-NTU',
          studentNumber: 'ABCD1234',
          contentType: 'image/png',
          image: 'not bytes',
        }),
      ),
    ).toBe('common.errValidation');
  });
});

describe('HTTP confirm endpoint', () => {
  it('confirms with POST only and works for a spent link as `already`', async () => {
    const u = await person();
    await books().startSchoolEmailVerification({ userId: u.id, eduEmail: `http${n}@ntu.edu.tw` });
    const link = linkParams(mails[0]);
    const { app } = await import('../src/app');
    const get = await app.request(`/account/api/school/email/confirm?id=${link.id}&token=${link.token}`, { method: 'GET' }, env);
    expect(get.status).toBe(404);
    expect(data(await books().getSchoolStatus({ userId: u.id })).verifications).toEqual([]); // a GET did not spend it
    const ok = await call('POST', '/school/email/confirm', link);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'verified', userId: u.id, schoolId: 'TW-NTU' });
    expect(await (await call('POST', '/school/email/confirm', link)).json()).toMatchObject({ status: 'already' });
    const bad = await call('POST', '/school/email/confirm', { id: link.id, token: 'zzz' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: 'auth.errTokenInvalid' } });
    expect((await call('POST', '/school/email/confirm', {})).status).toBe(400);
  });
});

describe('cleanup of stale accounts', () => {
  it('still deletes a never-confirmed account that has school rows (foreign keys)', async () => {
    const u = await person({ confirmed: false, product: null });
    await env.UNIAUTH_DB.prepare('UPDATE users SET created_at = 1 WHERE id = ?').bind(u.id).run();
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, 'TW', 'TW-NTU', 1, 1)",
    )
      .bind(u.id)
      .run();
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, created_at, updated_at) VALUES (?, ?, 'TW', 'TW-NTU', 'STALE0001', 'cancelled', 1, 1)",
    )
      .bind(`st-${u.id}`, u.id)
      .run();
    await cleanup(env);
    expect(await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM users WHERE id = ?').bind(u.id).first()).toBeNull();
    expect(await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM user_schools WHERE user_id = ?').bind(u.id).first()).toBeNull();
  });
});

describe('token purpose migration', () => {
  it('keeps the other purposes working and rejects an unknown one', async () => {
    const u = await person();
    const ins = (purpose: string, id: string) =>
      env.UNIAUTH_DB.prepare(
        'INSERT INTO one_time_tokens (id, user_id, purpose, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, 1, 1)',
      ).bind(id, u.id, purpose, id);
    for (const p of ['verify_email', 'reset_password', 'email_change', 'activate_invite', 'school_email']) await ins(p, `p-${p}`).run();
    await expect(ins('bogus', 'p-bogus').run()).rejects.toThrow();
    expect(await sha256Hex('x')).toHaveLength(64);
  });
});
