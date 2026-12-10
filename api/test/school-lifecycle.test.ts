import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMail } from '../src/mail/render';
import { MAIL_LANGS, type MailMessage, type SchoolNoticeKind } from '../src/mail/types';
import type { AuthEventMessage } from '../src/services/events';
import { issueMergeToken, requestMerge } from '../src/services/merge';
import { deleteAccount } from '../src/services/profile';
import { schoolHousekeeping } from '../src/services/school-review';
import { importSchools } from '../src/services/schools';
import { DAY } from '../src/lib/time';
import { books, captureMail, seedUser } from './helpers';

const school = (code: string, domain: string, region = 'TW') => ({
  name: `${code} University`,
  email_domain: domain,
  region,
  code,
  city: region === 'TW' ? 'TPE' : 'HKI',
});
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);

let n = 0;
async function person(opts: { product?: string | null; confirmed?: boolean } = {}) {
  const k = ++n;
  const email = `life${k}@example.com`;
  const id = await seedUser({ email, password: 'right-password' });
  if (opts.confirmed !== false) await env.UNIAUTH_DB.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
  if (opts.product !== null) {
    await env.UNIAUTH_DB.prepare('INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, 1, 2)')
      .bind(id, opts.product ?? 'unibooks')
      .run();
  }
  return { id, email };
}

const run = (sql: string, ...binds: unknown[]) =>
  env.UNIAUTH_DB.prepare(sql)
    .bind(...binds)
    .run();
const first = <T>(sql: string, ...binds: unknown[]) =>
  env.UNIAUTH_DB.prepare(sql)
    .bind(...binds)
    .first<T>();
const all = async <T>(sql: string, ...binds: unknown[]) =>
  (
    await env.UNIAUTH_DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results;

let verSeq = 0;
function addVerification(
  userId: string,
  region: string,
  schoolId: string,
  over: { email?: string | null; active?: number; expires?: number | null; method?: string } = {},
) {
  const email = over.email === undefined ? `v${++verSeq}-${userId.slice(0, 6)}@ntu.edu.tw` : over.email;
  return run(
    `INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, verified_at, expires_at, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 100, ?, ?, 100, 100)`,
    `sv-test-${++verSeq}`,
    userId,
    region,
    schoolId,
    email,
    over.method ?? 'email',
    over.expires === undefined ? Date.now() + 365 * DAY : over.expires,
    over.active ?? 1,
  );
}

async function addRequest(
  userId: string,
  region: string,
  schoolId: string,
  status: string,
  opts: { image?: boolean; number?: string; created?: number } = {},
) {
  const id = `rq-${userId.slice(0, 8)}-${++verSeq}`;
  const key = opts.image ? `student-ids/${userId}/${id}.png` : null;
  if (key) await env.UNIAUTH_STUDENT_IDS.put(key, PNG, { httpMetadata: { contentType: 'image/png' } });
  const at = opts.created ?? Date.now();
  await run(
    `INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, image_key, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    userId,
    region,
    schoolId,
    opts.number ?? `N${verSeq}0000${verSeq}`,
    key,
    status,
    at,
    at,
  );
  return { id, key: key ?? '' };
}

let events: AuthEventMessage[];
let mails: MailMessage[];
beforeAll(async () => {
  await importSchools(env, [school('NTU', 'ntu.edu.tw'), school('NCCU', 'nccu.edu.tw'), school('HKU', 'hku.hk', 'HK')], true);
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

const session = (userId: string) => ({ userId, sidHash: 'x', authTime: Date.now(), amr: ['pwd' as const] });

describe('merging accounts moves school data', () => {
  async function merge(keep: string, gone: string) {
    const token = await issueMergeToken(env, keep, gone);
    const res = await requestMerge(env, session(keep), token);
    if (res.status === 'pending') {
      const ack = await books().ackMerge({ requestId: res.requestId, ok: true });
      expect(ack).toMatchObject({ ok: true, data: { status: 'done' } });
    }
    return res;
  }

  it('merges declared schools, verifications and requests, cancels a clashing pending request, and republishes', async () => {
    const keep = await person();
    const gone = await person({ product: null });
    await run(
      "INSERT INTO user_schools VALUES (?, 'TW', 'TW-NTU', 1, 1), (?, 'TW', 'TW-NCCU', 1, 1), (?, 'HK', 'HK-HKU', 1, 1)",
      keep.id,
      gone.id,
      gone.id,
    );
    await run('UPDATE users SET school_prompted_at = 500 WHERE id = ?', keep.id);
    await run('UPDATE users SET school_prompted_at = 300 WHERE id = ?', gone.id);
    // TW: keep's verification lapsed, gone's is live → gone's wins. HK: both live → keep's wins.
    await addVerification(keep.id, 'TW', 'TW-NTU', { expires: 5, email: 'lapsed@ntu.edu.tw' });
    await addVerification(gone.id, 'TW', 'TW-NCCU', { email: 'fresh@nccu.edu.tw' });
    await addVerification(keep.id, 'HK', 'HK-HKU', { email: 'keeps@hku.hk' });
    await addVerification(gone.id, 'HK', 'HK-HKU', { email: 'drops@hku.hk' });
    // Requests: both pending in TW (gone's cancelled, photo deleted); gone alone pending in HK (moves).
    const clash = await addRequest(keep.id, 'TW', 'TW-NTU', 'pending', { image: true });
    const loser = await addRequest(gone.id, 'TW', 'TW-NCCU', 'pending', { image: true });
    const mover = await addRequest(gone.id, 'HK', 'HK-HKU', 'pending', { image: true });
    const reviewed = await addRequest(gone.id, 'TW', 'TW-NTU', 'rejected');
    await run('UPDATE student_id_requests SET reviewed_by = ? WHERE id = ?', gone.id, reviewed.id);

    await merge(keep.id, gone.id);

    expect(await all('SELECT region_code, school_id FROM user_schools WHERE user_id = ? ORDER BY region_code', keep.id)).toEqual([
      { region_code: 'HK', school_id: 'HK-HKU' },
      { region_code: 'TW', school_id: 'TW-NTU' },
    ]);
    expect(await all('SELECT 1 FROM user_schools WHERE user_id = ?', gone.id)).toEqual([]);
    expect(await all('SELECT region_code, edu_email FROM school_verifications WHERE user_id = ? ORDER BY region_code', keep.id)).toEqual([
      { region_code: 'HK', edu_email: 'keeps@hku.hk' },
      { region_code: 'TW', edu_email: 'fresh@nccu.edu.tw' },
    ]);
    expect(await all('SELECT 1 FROM school_verifications WHERE user_id = ?', gone.id)).toEqual([]);
    expect(
      await first('SELECT 1 AS x FROM school_verifications WHERE edu_email IN (?, ?)', 'drops@hku.hk', 'lapsed@ntu.edu.tw'),
    ).toBeNull(); // released

    expect(
      await first<{ status: string; user_id: string }>('SELECT status, user_id FROM student_id_requests WHERE id = ?', loser.id),
    ).toMatchObject({
      status: 'cancelled',
      user_id: keep.id,
    });
    expect(await env.UNIAUTH_STUDENT_IDS.get(loser.key)).toBeNull();
    expect(await env.UNIAUTH_STUDENT_IDS.get(clash.key)).not.toBeNull();
    expect(
      await first<{ status: string; user_id: string }>('SELECT status, user_id FROM student_id_requests WHERE id = ?', mover.id),
    ).toMatchObject({
      status: 'pending',
      user_id: keep.id,
    });
    expect(await env.UNIAUTH_STUDENT_IDS.get(mover.key)).not.toBeNull();
    expect(
      (await first<{ reviewed_by: string }>('SELECT reviewed_by FROM student_id_requests WHERE id = ?', reviewed.id))?.reviewed_by,
    ).toBe(keep.id);
    expect(
      (await first<{ school_prompted_at: number }>('SELECT school_prompted_at FROM users WHERE id = ?', keep.id))?.school_prompted_at,
    ).toBe(300);

    const verified = events.filter((e) => e.type === 'school.verified');
    expect(verified.map((e) => (e as { regionCode: string }).regionCode).sort()).toEqual(['HK', 'TW']);
    expect(events.filter((e) => e.type === 'school.declared')).toHaveLength(2);
    expect(events.every((e) => !('userId' in e) || e.userId === keep.id || e.type === ('account.merged' as string))).toBe(true);
  });

  it('moves everything when the surviving account has none, and sends nothing when neither has school data', async () => {
    const keep = await person();
    const gone = await person({ product: null });
    await run("INSERT INTO user_schools VALUES (?, 'TW', 'TW-NTU', 1, 1)", gone.id);
    await addVerification(gone.id, 'TW', 'TW-NTU', { email: 'solo@ntu.edu.tw' });
    await merge(keep.id, gone.id);
    expect((await first<{ edu_email: string }>('SELECT edu_email FROM school_verifications WHERE user_id = ?', keep.id))?.edu_email).toBe(
      'solo@ntu.edu.tw',
    );

    events.length = 0;
    const a = await person();
    const b = await person({ product: null });
    await merge(a.id, b.id);
    expect(events.filter((e) => e.type.startsWith('school.'))).toEqual([]);
  });

  it('a live verification of the surviving account beats a live one of the merged account only by being the survivor (survivor wins)', async () => {
    const keep = await person();
    const gone = await person({ product: null });
    await addVerification(keep.id, 'TW', 'TW-NTU', { email: 'survivor@ntu.edu.tw' });
    await addVerification(gone.id, 'TW', 'TW-NCCU', { email: 'loser@nccu.edu.tw' });
    await merge(keep.id, gone.id);
    expect((await first<{ edu_email: string }>('SELECT edu_email FROM school_verifications WHERE user_id = ?', keep.id))?.edu_email).toBe(
      'survivor@ntu.edu.tw',
    );
  });
});

describe('deleting an account', () => {
  it('removes every school row, the photos (by key and by prefix), tokens, and releases the address and number', async () => {
    const u = await person();
    await run("INSERT INTO user_schools VALUES (?, 'TW', 'TW-NTU', 1, 1)", u.id);
    await run('UPDATE users SET school_prompted_at = 9 WHERE id = ?', u.id);
    await addVerification(u.id, 'TW', 'TW-NTU', { email: 'gone-soon@ntu.edu.tw' });
    const pending = await addRequest(u.id, 'HK', 'HK-HKU', 'pending', { image: true });
    const approved = await addRequest(u.id, 'TW', 'TW-NTU', 'approved', { number: 'APPROVED-1' });
    // a photo that moved here in a merge keeps the previous owner's prefix; and a stray object under this user's prefix
    const moved = `student-ids/previous-owner/${crypto.randomUUID()}.png`;
    await env.UNIAUTH_STUDENT_IDS.put(moved, PNG);
    await run('UPDATE student_id_requests SET image_key = ? WHERE id = ?', moved, approved.id);
    const stray = `student-ids/${u.id}/stray.png`;
    await env.UNIAUTH_STUDENT_IDS.put(stray, PNG);
    await run(
      "INSERT INTO one_time_tokens (id, user_id, purpose, token_hash, expires_at, created_at) VALUES (?, ?, 'school_email', ?, 9e12, 1)",
      `t-${u.id}`,
      u.id,
      `h-${u.id}`,
    );

    await deleteAccount(env, session(u.id));

    for (const t of ['user_schools', 'school_verifications', 'student_id_requests', 'one_time_tokens']) {
      expect(await first(`SELECT 1 AS x FROM ${t} WHERE user_id = ?`, u.id), t).toBeNull();
    }
    for (const key of [pending.key, moved, stray]) expect(await env.UNIAUTH_STUDENT_IDS.get(key), key).toBeNull();
    expect(
      (await first<{ school_prompted_at: number | null }>('SELECT school_prompted_at FROM users WHERE id = ?', u.id))?.school_prompted_at,
    ).toBeNull();
    expect(events).toMatchObject([{ type: 'account.deleted', userId: u.id }]);

    // The campus address and the student number are free again for somebody else.
    const other = await person();
    await expect(addVerification(other.id, 'TW', 'TW-NTU', { email: 'gone-soon@ntu.edu.tw' })).resolves.toBeDefined();
    const third = await person();
    const filed = await books().submitStudentIdVerification({
      userId: third.id,
      schoolId: 'TW-NTU',
      studentNumber: 'APPROVED-1',
      contentType: 'image/png',
      image: PNG,
    });
    expect(filed.ok).toBe(true);
    expect(await first("SELECT 1 AS x FROM audit_events WHERE action = 'account.deleted' AND actor_id = ?", u.id)).not.toBeNull();
  });
});

describe('daily housekeeping', () => {
  it('cancels pending requests older than 30 days and deletes their photos; fresh ones stay', async () => {
    const u = await person();
    const old = await addRequest(u.id, 'TW', 'TW-NTU', 'pending', { image: true, created: Date.now() - 31 * DAY });
    const v = await person();
    const fresh = await addRequest(v.id, 'TW', 'TW-NTU', 'pending', { image: true });
    const report = await schoolHousekeeping(env);
    expect(report.expiredPending).toBeGreaterThanOrEqual(1);
    expect(
      await first<{ status: string; image_key: string | null }>('SELECT status, image_key FROM student_id_requests WHERE id = ?', old.id),
    ).toEqual({
      status: 'cancelled',
      image_key: null,
    });
    expect(await env.UNIAUTH_STUDENT_IDS.get(old.key)).toBeNull();
    expect((await first<{ status: string }>('SELECT status FROM student_id_requests WHERE id = ?', fresh.id))?.status).toBe('pending');
    expect(await env.UNIAUTH_STUDENT_IDS.get(fresh.key)).not.toBeNull();
  });

  it('retries a photo whose deletion failed earlier (the key was put back on the decided row)', async () => {
    const u = await person();
    const r = await addRequest(u.id, 'TW', 'TW-NTU', 'rejected', { image: true });
    await schoolHousekeeping(env);
    expect(await env.UNIAUTH_STUDENT_IDS.get(r.key)).toBeNull();
    expect(
      (await first<{ image_key: string | null }>('SELECT image_key FROM student_id_requests WHERE id = ?', r.id))?.image_key,
    ).toBeNull();
  });

  it('keeps the key when R2 refuses, so the next run can try again', async () => {
    const u = await person();
    const r = await addRequest(u.id, 'TW', 'TW-NTU', 'cancelled', { image: true });
    const spy = vi.spyOn(env.UNIAUTH_STUDENT_IDS, 'delete').mockRejectedValueOnce(new Error('r2 down'));
    await schoolHousekeeping(env);
    spy.mockRestore();
    expect((await first<{ image_key: string | null }>('SELECT image_key FROM student_id_requests WHERE id = ?', r.id))?.image_key).toBe(
      r.key,
    );
    await schoolHousekeeping(env);
    expect(await env.UNIAUTH_STUDENT_IDS.get(r.key)).toBeNull();
  });

  it('deletes rejected and cancelled rows after a year, keeps approved ones', async () => {
    const u = await person();
    const oldRejected = await addRequest(u.id, 'TW', 'TW-NTU', 'rejected', { created: 1 });
    const oldApproved = await addRequest(u.id, 'HK', 'HK-HKU', 'approved', { created: 1 });
    await schoolHousekeeping(env);
    expect(await first('SELECT 1 AS x FROM student_id_requests WHERE id = ?', oldRejected.id)).toBeNull();
    expect(await first('SELECT 1 AS x FROM student_id_requests WHERE id = ?', oldApproved.id)).not.toBeNull();
  });

  it('sweeps stored photos no row points at, but only once they are a day old', async () => {
    const u = await person();
    const ghost = `student-ids/${u.id}/ghost-${n}.png`;
    await env.UNIAUTH_STUDENT_IDS.put(ghost, PNG);
    const live = await addRequest(u.id, 'TW', 'TW-NTU', 'pending', { image: true });
    await schoolHousekeeping(env);
    expect(await env.UNIAUTH_STUDENT_IDS.get(ghost)).not.toBeNull(); // too fresh: an upload may be mid-flight
    await schoolHousekeeping(env, Date.now() + 2 * DAY);
    expect(await env.UNIAUTH_STUDENT_IDS.get(ghost)).toBeNull();
    expect(await env.UNIAUTH_STUDENT_IDS.get(live.key)).not.toBeNull(); // referenced
  });

  it('reminds 30 days ahead, once per expiry, only active confirmed-account verifications; a renewal is reminded again', async () => {
    const u = await person();
    await run("UPDATE users SET locale = 'en' WHERE id = ?", u.id);
    await addVerification(u.id, 'TW', 'TW-NTU', { expires: Date.now() + 10 * DAY, email: `soon${u.id.slice(0, 5)}@ntu.edu.tw` });
    const far = await person();
    await addVerification(far.id, 'TW', 'TW-NTU', { expires: Date.now() + 90 * DAY });
    const off = await person();
    await addVerification(off.id, 'TW', 'TW-NTU', { expires: Date.now() + 10 * DAY, active: 0 });
    const lapsed = await person();
    await addVerification(lapsed.id, 'TW', 'TW-NTU', { expires: Date.now() - DAY });

    await schoolHousekeeping(env);
    const notices = () => mails.filter((m): m is Extract<MailMessage, { type: 'school_notice' }> => m.type === 'school_notice');
    expect(notices().map((m) => m.to)).toEqual([u.email]);
    expect(notices()[0]).toMatchObject({ kind: 'verificationExpiring', schoolName: 'NTU University', lang: 'en' });
    await schoolHousekeeping(env);
    expect(notices()).toHaveLength(1);

    await run('UPDATE school_verifications SET expires_at = expires_at + ? WHERE user_id = ?', 5 * DAY, u.id); // a renewal moved it
    await schoolHousekeeping(env);
    expect(notices()).toHaveLength(2);
  });
});

describe('mail rendering', () => {
  const kinds: SchoolNoticeKind[] = ['studentIdApproved', 'studentIdRejected', 'verificationRevoked', 'verificationExpiring'];
  const env2 = { SITE_ORIGIN: 'https://cycleuni.com', ABOUT_CYCLEUNI: 'https://cycleuni.com/about/' };

  it.each(MAIL_LANGS.flatMap((l) => kinds.map((k) => [l, k] as const)))(
    'renders %s %s with the school, reason and date filled in',
    (lang, kind) => {
      const mail = buildMail(
        {
          type: 'school_notice',
          kind,
          to: 'a@example.com',
          name: 'A',
          lang,
          schoolName: 'Test <U>',
          reason: 'blurry & dark',
          expiresAt: Date.UTC(2028, 0, 31),
        },
        env2,
      );
      if (!mail) throw new Error('no mail');
      expect(mail.text + mail.subject).not.toMatch(/\{\w+\}|schoolNotice\./);
      expect(mail.html).toContain('Test &lt;U&gt;'); // escaped
      expect(mail.html).not.toContain('Test <U>');
      if (kind === 'studentIdApproved' || kind === 'verificationExpiring') expect(mail.text).toContain('2028-01-31');
      if (kind === 'studentIdRejected' || kind === 'verificationRevoked') expect(mail.text).toContain('blurry & dark');
      expect(mail.html).not.toContain('forgot-password'); // not a password-reset notice
    },
  );

  it.each(MAIL_LANGS)('renders the school e-mail link in %s as a button to the site origin', (lang) => {
    const mail = buildMail(
      { type: 'account_link', kind: 'schoolEmail', to: 'a@ntu.edu.tw', name: 'A', lang, path: '/account/verify-school-email?id=i&token=t' },
      env2,
    );
    if (!mail) throw new Error('no mail');
    expect(mail.text).toContain('https://cycleuni.com/account/verify-school-email?id=i&token=t');
    expect(mail.subject).not.toContain('schoolEmail.');
    expect(
      buildMail({ type: 'account_link', kind: 'schoolEmail', to: 'a@ntu.edu.tw', name: 'A', lang, path: '//evil.test/x' }, env2),
    ).toBeNull();
  });
});
