/** A school's administrators and invitations: docs/07-admin-roles.md, docs/02-rpc-api.md §6.4. */
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { setQueryProbe } from '../src/db';
import { sha256Hex } from '../src/lib/crypto';
import type { MailMessage } from '../src/mail/types';
import { adminRoutes } from '../src/routes/admin';
import { cleanup } from '../src/services/invites';
import { issueMergeToken } from '../src/services/merge';
import { acceptStaffInvite, inviteCapKey } from '../src/services/school-staff';
import { importSchools } from '../src/services/schools';
import { createSession, readSession } from '../src/services/sessions';
import {
  API,
  call,
  captureEvents,
  captureMail,
  cou,
  data,
  login,
  post,
  production,
  putIdentity,
  seedUser,
  stubTurnstile,
  versionOf,
} from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
const DAY = 86_400_000;
const A = 'TW-SSA';
const B = 'TW-SSB';
const SCHOOLS = [
  { name: 'School SA', email_domain: 'ss-a.edu.tw', region: 'TW', code: 'SSA', city: 'TPE' },
  { name: 'School SB', email_domain: 'ss-b.edu.tw', region: 'TW', code: 'SSB', city: 'TPE' },
];

let n = 0;
async function person(label = 'p') {
  const email = `ss-${label}${++n}@example.com`;
  return { id: await seedUser({ email, password: PW }), email };
}
const signedIn = async (label = 'p') => {
  const p = await person(label);
  return { ...p, cookie: await login(p.email, PW) };
};

async function putGrant(userId: string, role: string, school = A): Promise<string> {
  const id = `g-${crypto.randomUUID()}`;
  await d1
    .prepare("INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES (?, ?, ?, 'school', ?, ?)")
    .bind(id, userId, role, school, Date.now())
    .run();
  return id;
}
async function admin(role: string, school = A) {
  const p = await signedIn(role);
  return { ...p, grant: await putGrant(p.id, role, school) };
}
const roleRows = async (school = A) =>
  (
    await d1
      .prepare('SELECT id, user_id, role FROM staff_roles WHERE scope_value = ? ORDER BY created_at, id')
      .bind(school)
      .all<{ id: string; user_id: string; role: string }>()
  ).results;
const clearSchool = async (school = A) => {
  await d1.prepare('DELETE FROM staff_roles WHERE scope_value = ?').bind(school).run();
  await d1.prepare('DELETE FROM staff_invites WHERE school_id = ?').bind(school).run();
};
const inviteRows = async (school = A) =>
  (await d1.prepare('SELECT * FROM staff_invites WHERE school_id = ? ORDER BY created_at, id').bind(school).all<Record<string, unknown>>())
    .results;

let root: { id: string; email: string; cookie: string };
let mails: MailMessage[];
let events: ReturnType<typeof captureEvents>;

const code = async (res: Response) => (await res.json<{ error: { code: string } }>()).error.code;
const invite = (cookie: string, email: string, role = 'school_it', school = A) =>
  call('POST', `/admin/schools/${school}/staff`, { email, role }, cookie);
/** The `{ id, token }` of the newest invitation mail to this address. */
function linkTo(email: string): { id: string; token: string } {
  const mail = mails.findLast((m) => m.type === 'school_staff' && m.kind === 'invite' && m.to === email);
  if (mail?.type !== 'school_staff' || !mail.path) throw new Error('no invitation mail');
  const url = new URL(mail.path, 'https://x.test');
  expect(url.pathname).toBe('/account/school-invite');
  return { id: url.searchParams.get('id') ?? '', token: url.searchParams.get('token') ?? '' };
}
const accept = (link: { id: string; token: string }, cookie?: string) => post('/staff-invites/accept', link, cookie);
const preview = (link: { id: string; token: string }) => post('/staff-invites/preview', link);

beforeAll(async () => {
  stubTurnstile();
  await importSchools(env, SCHOOLS, true);
  const p = await person('root');
  await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(p.id).run();
  root = { ...p, cookie: await login(p.email, PW) };
});
beforeEach(async () => {
  stubTurnstile();
  events = captureEvents();
  mails = captureMail();
  // The daily mail counters are per school and per address: each test starts from none.
  for (const school of [A, B]) await env.UNIAUTH_KV.delete(inviteCapKey(school));
  await clearSchool(A);
  await clearSchool(B);
});
afterEach(() => {
  setQueryProbe(undefined);
  vi.restoreAllMocks();
});

describe('inviting', () => {
  it('an owner gets the same answer for a known, an unknown, a locked and an already administering address', async () => {
    const owner = await admin('school_owner');
    const known = await person('known');
    const locked = await person('locked');
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(locked.id).run();
    const holder = await admin('school_it');
    const shapes = new Set<string>();
    for (const email of [known.email, `ss-nobody${++n}@example.com`, locked.email, holder.email]) {
      const res = await invite(owner.cookie, email);
      expect(res.status, email).toBe(201);
      const body = await res.json<{ invitation: Record<string, unknown> }>();
      expect(body.invitation.email).toBe(email);
      shapes.add(JSON.stringify([Object.keys(body), Object.keys(body.invitation).sort()]));
    }
    expect(shapes.size).toBe(1);
    const list = await (
      await call('GET', `/admin/schools/${A}/staff`, undefined, owner.cookie)
    ).json<{
      staff: { userId: string }[];
      invitations: { email: string; expired: boolean }[];
    }>();
    expect(list.invitations).toHaveLength(4);
    expect(list.invitations.every((i) => !i.expired)).toBe(true);
    expect(list.staff.map((s) => s.userId).sort()).toEqual([owner.id, holder.id].sort());
    expect(mails.filter((m) => m.type === 'school_staff' && m.kind === 'invite')).toHaveLength(4);
  });

  it('keeps one open invitation per address, school and role: sending again replaces the token', async () => {
    const owner = await admin('school_owner');
    const to = await signedIn('again');
    expect((await invite(owner.cookie, to.email.toUpperCase())).status).toBe(201);
    const first = linkTo(to.email);
    expect((await invite(owner.cookie, to.email)).status).toBe(201);
    const second = linkTo(to.email);
    expect(second.id).toBe(first.id);
    expect(await inviteRows()).toHaveLength(1);
    expect((await inviteRows())[0]?.token_hash).toBe(await sha256Hex(second.token));
    expect(await code(await accept(first, to.cookie))).toBe('admin.errInviteInvalid');
    expect((await invite(owner.cookie, to.email, 'school_academic')).status).toBe(201);
    expect(await inviteRows()).toHaveLength(2);
  });

  it('grants at once only for a platform admin and only to a confirmed address', async () => {
    const confirmed = await person('confirmed');
    const unconfirmed = await seedUser({ email: `ss-unconf${++n}@example.com`, verified: false });
    const res = await invite(root.cookie, confirmed.email, 'school_owner');
    expect(res.status).toBe(201);
    const body = await res.json<{ grant: { id: string } }>();
    expect(Object.keys(body)).toEqual(['grant']);
    expect(await roleRows()).toEqual([{ id: body.grant.id, user_id: confirmed.id, role: 'school_owner' }]);
    expect(await inviteRows()).toHaveLength(0);
    expect(mails.map((m) => (m.type === 'school_staff' ? `${m.kind}:${m.to}` : m.type))).toEqual([`added:${confirmed.email}`]);
    expect(events.cou.map((e) => e.type)).toContain('staff.changed');
    // already holds it
    expect((await invite(root.cookie, confirmed.email, 'school_owner')).status).toBe(409);

    const u = await d1.prepare('SELECT email FROM users WHERE id = ?').bind(unconfirmed).first<{ email: string }>();
    expect(Object.keys(await (await invite(root.cookie, u?.email ?? '')).json<object>())).toEqual(['invitation']);
    expect(await roleRows()).toHaveLength(1);
    // an owner never grants at once
    const owner = await admin('school_owner');
    const other = await person('other');
    expect(Object.keys(await (await invite(owner.cookie, other.email)).json<object>())).toEqual(['invitation']);
  });

  it('refuses school IT and academic affairs', async () => {
    const it1 = await admin('school_it');
    const academic = await admin('school_academic');
    const owner = await admin('school_owner');
    await invite(owner.cookie, 'ss-x@example.com');
    const id = String((await inviteRows())[0]?.id);
    for (const who of [it1, academic]) {
      for (const [m, path, body] of [
        ['POST', `/admin/schools/${A}/staff`, { email: 'ss-y@example.com', role: 'school_owner' }],
        ['PATCH', `/admin/schools/${A}/staff/${owner.grant}`, { role: 'school_it' }],
        ['DELETE', `/admin/schools/${A}/staff/${owner.grant}`, undefined],
        ['DELETE', `/admin/schools/${A}/invitations/${id}`, undefined],
        ['POST', `/admin/schools/${A}/invitations/${id}/resend`, {}],
      ] as const) {
        expect((await call(m, path, body, who.cookie)).status, `${who.email} ${m} ${path}`).toBe(403);
      }
    }
    expect((await call('GET', `/admin/schools/${A}/staff`, undefined, it1.cookie)).status).toBe(200);
    expect((await call('GET', `/admin/schools/${A}/staff`, undefined, academic.cookie)).status).toBe(403);
    expect(await roleRows()).toHaveLength(3);
    expect(await inviteRows()).toHaveLength(1);
  });

  it('answers 404 to the owner of another school on every route, and changes nothing', async () => {
    const owner = await admin('school_owner', A);
    const theirs = await admin('school_owner', B);
    const second = await admin('school_it', B);
    await invite(theirs.cookie, 'ss-z@example.com', 'school_it', B);
    const id = String((await inviteRows(B))[0]?.id);
    const before = JSON.stringify([await roleRows(B), await inviteRows(B)]);
    const routes = adminRoutes.routes.filter((r) => r.method !== 'ALL' && /^\/admin\/schools\/:id\/(staff|invitations)/.test(r.path));
    const keys = [...new Set(routes.map((r) => `${r.method} ${r.path}`))];
    expect(keys).toHaveLength(6);
    for (const key of keys) {
      const [method = '', route = ''] = key.split(' ');
      for (const school of [B, 'TW-NOPE']) {
        const path = route.replace(':id', school).replace(':grantId', second.grant).replace(':inviteId', id);
        const res = await call(method, path, method === 'GET' ? undefined : { email: 'ss-w@example.com', role: 'school_it' }, owner.cookie);
        expect(res.status, `${method} ${path}`).toBe(404);
      }
      // and through the caller's own school, the other school's rows do not exist
      if (route.includes('/:grantId') || route.includes('/:inviteId')) {
        const path = route.replace(':id', A).replace(':grantId', second.grant).replace(':inviteId', id);
        expect((await call(method, path, { role: 'school_owner' }, owner.cookie)).status, `${method} ${path}`).toBe(404);
      }
    }
    // a platform admin: a school that does not exist is 404 too
    expect((await call('GET', '/admin/schools/TW-NOPE/staff', undefined, root.cookie)).status).toBe(404);
    expect((await invite(root.cookie, 'ss-w@example.com', 'school_it', 'TW-NOPE')).status).toBe(404);
    expect(JSON.stringify([await roleRows(B), await inviteRows(B)])).toBe(before);
  });

  it('validates the body', async () => {
    const owner = await admin('school_owner');
    for (const body of [{ email: 'nope', role: 'school_it' }, { email: 'a@example.com', role: 'platform_admin' }, {}]) {
      expect((await call('POST', `/admin/schools/${A}/staff`, body, owner.cookie)).status).toBe(400);
    }
    expect((await call('PATCH', `/admin/schools/${A}/staff/${owner.grant}`, { role: 'unicou_admin' }, owner.cookie)).status).toBe(400);
  });

  it('needs a recent sign-in', async () => {
    const owner = await admin('school_owner');
    await d1
      .prepare('UPDATE auth_sessions SET auth_time = ? WHERE user_id = ?')
      .bind(Date.now() - 3_600_000, owner.id)
      .run();
    expect(await code(await invite(owner.cookie, 'ss-r@example.com'))).toBe('auth.errRecentSignInRequired');
    expect(await code(await call('DELETE', `/me/school-roles/${owner.grant}`, undefined, owner.cookie))).toBe(
      'auth.errRecentSignInRequired',
    );
  });

  it('caps the open invitations of a school at 20, and two at once cannot pass it', async () => {
    const owner = await admin('school_owner');
    const hash = await sha256Hex('x');
    for (let i = 0; i < 19; i++) {
      await d1
        .prepare(
          "INSERT INTO staff_invites (id, email, role, school_id, token_hash, created_at, sent_at, expires_at) VALUES (?, ?, 'school_it', ?, ?, 1, 1, ?)",
        )
        .bind(`cap-${i}`, `cap${i}@example.com`, A, hash, Date.now() + DAY)
        .run();
    }
    const both = await Promise.all([invite(owner.cookie, 'ss-cap-a@example.com'), invite(owner.cookie, 'ss-cap-b@example.com')]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await code(both.find((r) => r.status === 409) as Response)).toBe('admin.errInviteLimit');
    expect(await inviteRows()).toHaveLength(20);
    // sending again to an address that has one is no new invitation
    expect((await invite(owner.cookie, 'cap0@example.com')).status).toBe(201);
    // an expired one is not open any more
    await d1.prepare("UPDATE staff_invites SET expires_at = 1 WHERE id = 'cap-1'").run();
    expect((await invite(owner.cookie, 'ss-cap-c@example.com')).status).toBe(201);
    // ...and cannot be revived past the cap
    expect(await code(await call('POST', `/admin/schools/${A}/invitations/cap-1/resend`, {}, owner.cookie))).toBe('admin.errInviteLimit');
  });

  it('caps the invitation mails per school and day, and per address and hour', async () => {
    const owner = await admin('school_owner');
    await env.UNIAUTH_KV.put(inviteCapKey(A), '30');
    expect(await code(await invite(owner.cookie, 'ss-day@example.com'))).toBe('common.errThrottled');
    expect(await inviteRows()).toHaveLength(0);
    await env.UNIAUTH_KV.delete(inviteCapKey(A));
    const email = `ss-hour${++n}@example.com`;
    for (let i = 0; i < 6; i++) expect((await invite(owner.cookie, email)).status).toBe(201);
    expect(await code(await invite(owner.cookie, email))).toBe('common.errThrottled');
    expect(mails.filter((m) => m.to === email)).toHaveLength(6);
  });

  it('withdraws and resends: the old link stops working', async () => {
    const owner = await admin('school_owner');
    const to = await signedIn('resend');
    await invite(owner.cookie, to.email);
    const old = linkTo(to.email);
    await d1.prepare('UPDATE staff_invites SET expires_at = 1 WHERE id = ?').bind(old.id).run();
    const res = await call('POST', `/admin/schools/${A}/invitations/${old.id}/resend`, {}, owner.cookie);
    expect(res.status).toBe(200);
    expect((await res.json<{ invitation: { expiresAt: number } }>()).invitation.expiresAt).toBeGreaterThan(Date.now() + 6 * DAY);
    const fresh = linkTo(to.email);
    expect(fresh.token).not.toBe(old.token);
    expect(await code(await preview(old))).toBe('admin.errInviteInvalid');
    expect((await preview(fresh)).status).toBe(200);
    expect((await call('DELETE', `/admin/schools/${A}/invitations/${old.id}`, undefined, owner.cookie)).status).toBe(204);
    expect(await code(await accept(fresh, to.cookie))).toBe('admin.errInviteInvalid');
    expect((await call('DELETE', `/admin/schools/${A}/invitations/${old.id}`, undefined, owner.cookie)).status).toBe(404);
    expect((await call('POST', `/admin/schools/${A}/invitations/${old.id}/resend`, {}, owner.cookie)).status).toBe(404);
  });

  it('writes the mail in the account’s language when there is one, else the inviter’s', async () => {
    const owner = await admin('school_owner');
    await d1.prepare("UPDATE users SET locale = 'zh-HK' WHERE id = ?").bind(owner.id).run();
    const tw = await person('tw');
    await d1.prepare("UPDATE users SET locale = 'zh-TW' WHERE id = ?").bind(tw.id).run();
    await invite(owner.cookie, tw.email);
    await invite(owner.cookie, 'ss-lang@example.com');
    expect(mails.map((m) => m.lang)).toEqual(['zh-TW', 'zh-HK']);
  });
});

describe('preview', () => {
  it('shows the school, the role and the masked address, and nothing for a wrong token', async () => {
    const owner = await admin('school_owner');
    await d1.prepare('UPDATE schools SET translations = ? WHERE id = ?').bind('{"zh-TW":{"name":"甲校"}}', A).run();
    await invite(owner.cookie, 'someone@example.com', 'school_academic');
    const link = linkTo('someone@example.com');
    const res = await preview(link);
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, unknown>>();
    expect(body).toEqual({
      schoolName: { name: 'School SA', translations: { 'zh-TW': { name: '甲校' } } },
      role: 'school_academic',
      email: 's***@example.com',
      expiresAt: expect.any(Number) as number,
    });
    for (const bad of [
      { id: link.id, token: 'wrong' },
      { id: 'nope', token: link.token },
    ]) {
      const refused = await preview(bad);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ error: { code: 'admin.errInviteInvalid' } });
    }
    // the token is not read from the address
    expect((await app.request(`${API}/staff-invites/preview?id=${link.id}&token=${link.token}`, {}, env)).status).toBe(404);
    // the same origin and body size rules as the other link pages
    expect((await post('/staff-invites/preview', link, undefined, { Origin: 'https://evil.test' })).status).toBe(403);
    expect((await post('/staff-invites/preview', { ...link, pad: 'x'.repeat(20_000) })).status).toBe(413);
  });
});

describe('accepting', () => {
  async function invited(role = 'school_it') {
    const owner = await admin('school_owner');
    const to = await signedIn('to');
    await invite(owner.cookie, to.email, role);
    return { owner, to, link: linkTo(to.email) };
  }

  it('grants the role once, tells the products and records it', async () => {
    const { owner, to, link } = await invited('school_owner');
    expect((await accept(link)).status).toBe(401);
    const res = await accept(link, to.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ schoolId: A, role: 'school_owner' });
    expect((await roleRows()).filter((r) => r.user_id === to.id)).toEqual([expect.objectContaining({ role: 'school_owner' })]);
    expect(events.cou.filter((e) => e.type === 'staff.changed' && e.userId === to.id)).toHaveLength(1);
    expect(data(await cou().getStaffScopes({ userId: to.id })).roles).toEqual([
      { role: 'school_owner', scopeType: 'school', scopeValue: A },
    ]);
    expect((await inviteRows())[0]).toMatchObject({ accepted_by: to.id, invited_by: owner.id });
    expect(await code(await accept(link, to.cookie))).toBe('admin.errInviteInvalid');
    expect(await code(await preview(link))).toBe('admin.errInviteInvalid');
    const actions = (
      await d1.prepare('SELECT action FROM audit_events WHERE school_id = ? AND actor_id = ?').bind(A, to.id).all<{ action: string }>()
    ).results.map((r) => r.action);
    expect(actions.sort()).toEqual(['admin.school_staff_invite_accepted', 'admin.staff_granted']);
  });

  it('two at once make one grant', async () => {
    const { to, link } = await invited();
    const both = await Promise.all([accept(link, to.cookie), accept(link, to.cookie)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await code(both.find((r) => r.status === 400) as Response)).toBe('admin.errInviteInvalid');
    expect((await roleRows()).filter((r) => r.user_id === to.id)).toHaveLength(1);
  });

  it('gives one answer for wrong, expired, withdrawn and accepted, before looking at who asks', async () => {
    const { to, link } = await invited();
    const stranger = await signedIn('stranger');
    expect(await code(await accept({ id: link.id, token: 'wrong' }, to.cookie))).toBe('admin.errInviteInvalid');
    await d1.prepare('UPDATE staff_invites SET expires_at = 1 WHERE id = ?').bind(link.id).run();
    expect(await code(await accept(link, to.cookie))).toBe('admin.errInviteInvalid');
    expect(await code(await accept(link, stranger.cookie))).toBe('admin.errInviteInvalid');
    await d1.prepare('DELETE FROM staff_invites WHERE id = ?').bind(link.id).run();
    expect(await code(await accept(link, to.cookie))).toBe('admin.errInviteInvalid');
  });

  it('refuses another address and an unconfirmed one', async () => {
    const { to, link } = await invited();
    const stranger = await signedIn('stranger');
    const res = await accept(link, stranger.cookie);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe('admin.errInviteOtherAddress');
    await d1.prepare('UPDATE users SET email_verified_at = NULL WHERE id = ?').bind(to.id).run();
    expect(await code(await accept(link, to.cookie))).toBe('admin.errInviteOtherAddress');
    expect(await roleRows()).toHaveLength(1);
    expect((await inviteRows())[0]?.accepted_at).toBeNull();
  });

  it('stops working when the inviter loses the right, until somebody who has it sends it again', async () => {
    const { owner, to, link } = await invited('school_owner');
    const colleague = await admin('school_owner');
    const listed = async () =>
      (await (await call('GET', `/admin/schools/${A}/staff`, undefined, colleague.cookie)).json<{ invitations: { expired: boolean }[] }>())
        .invitations;
    for (const [lose, regain] of [
      ["UPDATE staff_roles SET role = 'school_it' WHERE id = ?", "UPDATE staff_roles SET role = 'school_owner' WHERE id = ?"],
      ['UPDATE users SET is_active = 0 WHERE id = ?', 'UPDATE users SET is_active = 1 WHERE id = ?'],
    ] as const) {
      const id = lose.includes('users') ? owner.id : owner.grant;
      await d1.prepare(lose).bind(id).run();
      expect(await listed()).toMatchObject([{ expired: true }]);
      expect(await code(await preview(link))).toBe('admin.errInviteInvalid');
      expect(await code(await accept(link, to.cookie))).toBe('admin.errInviteInvalid');
      await d1.prepare(regain).bind(id).run();
      expect(await listed()).toMatchObject([{ expired: false }]);
    }
    expect((await call('DELETE', `/admin/schools/${A}/staff/${owner.grant}`, undefined, colleague.cookie)).status).toBe(204);
    expect(await code(await accept(link, to.cookie))).toBe('admin.errInviteInvalid');
    expect((await roleRows()).map((r) => r.user_id)).toEqual([colleague.id]);
    expect((await call('POST', `/admin/schools/${A}/invitations/${link.id}/resend`, {}, colleague.cookie)).status).toBe(200);
    expect((await accept(linkTo(to.email), to.cookie)).status).toBe(200);
  });

  it('refuses a locked account', async () => {
    const { to, link } = await invited();
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(to.id).run();
    expect((await accept(link, to.cookie)).status).toBe(401);
    expect(await roleRows()).toHaveLength(1);
  });

  it('follows the staff sign-in rules where they are enforced', async () => {
    const { to, link } = await invited();
    const session = async (amr: ['pwd'] | ['google']) => {
      const read = await readSession(env, await createSession(env, to.id, amr, {}));
      if (!read) throw new Error('no session');
      return read;
    };
    await expect(acceptStaffInvite(production(), await session(['pwd']), link)).rejects.toMatchObject({
      code: 'auth.errSecondFactorRequired',
    });
    await putIdentity(to.id);
    const strong = await session(['google']);
    await expect(acceptStaffInvite(production(), { ...strong, authTime: Date.now() - 3_600_000 }, link)).rejects.toMatchObject({
      code: 'auth.errRecentSignInRequired',
    });
    await expect(acceptStaffInvite(production(), strong, link)).resolves.toEqual({ schoolId: A, role: 'school_it' });
  });

  it('refuses an old sign-in', async () => {
    const { to, link } = await invited();
    await d1
      .prepare('UPDATE auth_sessions SET auth_time = ? WHERE user_id = ?')
      .bind(Date.now() - 3_600_000, to.id)
      .run();
    expect(await code(await accept(link, to.cookie))).toBe('auth.errRecentSignInRequired');
  });

  it('uses the invitation up when the person already has the role', async () => {
    const { to, link } = await invited();
    await putGrant(to.id, 'school_it');
    events.clear();
    expect((await accept(link, to.cookie)).status).toBe(200);
    expect((await roleRows()).filter((r) => r.user_id === to.id)).toHaveLength(1);
    expect((await inviteRows())[0]?.accepted_by).toBe(to.id);
    expect(events.all).toEqual([]);
  });

  it('never puts the token in an audit row, a log or an answer', async () => {
    const logged: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args));
    }
    const owner = await admin('school_owner');
    const to = await signedIn('quiet');
    const answers = [await (await invite(owner.cookie, to.email)).text()];
    const link = linkTo(to.email);
    answers.push(await (await call('GET', `/admin/schools/${A}/staff`, undefined, owner.cookie)).text());
    answers.push(await (await preview(link)).text());
    answers.push(await (await accept(link, to.cookie)).text());
    const rows = await d1.prepare('SELECT * FROM audit_events WHERE school_id = ?').bind(A).all();
    expect(rows.results.length).toBeGreaterThanOrEqual(3);
    const stored = JSON.stringify([rows.results, await inviteRows(), answers, logged]);
    expect(stored).not.toContain(link.token);
    expect(JSON.stringify(rows.results)).not.toContain(to.email);
    expect(answers.join('')).not.toContain(await sha256Hex(link.token));
  });
});

describe('removing and changing', () => {
  const del = (cookie: string, grantId: string, school = A) =>
    call('DELETE', `/admin/schools/${school}/staff/${grantId}`, undefined, cookie);
  const patch = (cookie: string, grantId: string, role: string) => call('PATCH', `/admin/schools/${A}/staff/${grantId}`, { role }, cookie);
  const owners = async () => (await roleRows()).filter((r) => r.role === 'school_owner');

  it('removes and changes a role, telling the products', async () => {
    const owner = await admin('school_owner');
    const other = await admin('school_it');
    const before = await versionOf(other.id);
    expect((await patch(owner.cookie, other.grant, 'school_academic')).status).toBe(204);
    // products order what they hear by the standing version
    expect(await versionOf(other.id)).toBeGreaterThan(before);
    expect((await roleRows()).find((r) => r.id === other.grant)?.role).toBe('school_academic');
    expect(await code(await patch(owner.cookie, other.grant, 'school_academic'))).toBe('common.errConflict');
    await putGrant(other.id, 'school_it');
    expect(await code(await patch(owner.cookie, other.grant, 'school_it'))).toBe('common.errConflict');
    expect((await del(owner.cookie, other.grant)).status).toBe(204);
    expect((await del(owner.cookie, other.grant)).status).toBe(404);
    expect(events.cou.filter((e) => e.userId === other.id)).toHaveLength(2);
    const actions = (
      await d1.prepare('SELECT action FROM audit_events WHERE school_id = ? AND target_id = ?').bind(A, other.id).all<{ action: string }>()
    ).results.map((r) => r.action);
    expect(actions.sort()).toEqual(['admin.staff_granted', 'admin.staff_revoked', 'admin.staff_revoked']);
    // another kind of role is not the school's to touch
    const reviewer = await person('rev');
    const id = `g-rev-${n}`;
    await d1
      .prepare("INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES (?, ?, ?, 'school', ?, 1)")
      .bind(id, reviewer.id, 'unicou_school_admin', A)
      .run();
    expect((await del(owner.cookie, id)).status).toBe(404);
    expect((await patch(owner.cookie, id, 'school_it')).status).toBe(404);
  });

  it('keeps the last live owner against the school, not against the platform', async () => {
    const owner = await admin('school_owner');
    const locked = await admin('school_owner');
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(locked.id).run();
    for (const res of [
      await del(owner.cookie, owner.grant),
      await patch(owner.cookie, owner.grant, 'school_it'),
      await call('DELETE', `/me/school-roles/${owner.grant}`, undefined, owner.cookie),
    ]) {
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('admin.errLastSchoolOwner');
    }
    expect(await owners()).toHaveLength(2);
    expect((await del(root.cookie, owner.grant)).status).toBe(204);
  });

  it('leaves one owner when two remove each other at once', async () => {
    for (let i = 0; i < 3; i++) {
      await clearSchool();
      const a = await admin('school_owner');
      const b = await admin('school_owner');
      const both = await Promise.all([del(a.cookie, b.grant), del(b.cookie, a.grant)]);
      expect(await owners()).toHaveLength(1);
      expect(both.filter((r) => r.status === 204)).toHaveLength(1);
    }
  });

  it('leaves one owner when an owner leaves while the other removes them', async () => {
    const a = await admin('school_owner');
    const b = await admin('school_owner');
    const both = await Promise.all([call('DELETE', `/me/school-roles/${a.grant}`, undefined, a.cookie), del(b.cookie, a.grant)]);
    expect(both.filter((r) => r.status === 204)).toHaveLength(1);
    expect((await owners()).map((o) => o.id)).toEqual([b.grant]);
  });

  it('leaves one owner when two demote each other at once', async () => {
    const a = await admin('school_owner');
    const b = await admin('school_owner');
    await Promise.all([patch(a.cookie, b.grant, 'school_it'), patch(b.cookie, a.grant, 'school_it')]);
    expect(await owners()).toHaveLength(1);
  });

  it('lets each job see and give up its own role', async () => {
    const owner = await admin('school_owner');
    const academic = await admin('school_academic');
    await putGrant(academic.id, 'school_it', B);
    const mine = await (
      await call('GET', '/me/school-roles', undefined, academic.cookie)
    ).json<{
      roles: { id: string; role: string; school: { id: string; name: string } }[];
    }>();
    expect(mine.roles.map((r) => [r.school.name, r.role])).toEqual([
      ['School SA', 'school_academic'],
      ['School SB', 'school_it'],
    ]);
    // another person's grant does not exist here
    expect((await call('DELETE', `/me/school-roles/${owner.grant}`, undefined, academic.cookie)).status).toBe(404);
    expect((await call('DELETE', `/me/school-roles/${academic.grant}`, undefined, academic.cookie)).status).toBe(204);
    expect((await roleRows()).map((r) => r.user_id)).toEqual([owner.id]);
    const it1 = await admin('school_it');
    expect((await call('DELETE', `/me/school-roles/${it1.grant}`, undefined, it1.cookie)).status).toBe(204);
    expect((await call('GET', '/me/school-roles', undefined)).status).toBe(401);
  });

  it('lets a platform admin who is the last owner leave', async () => {
    const id = await putGrant(root.id, 'school_owner');
    expect((await call('DELETE', `/me/school-roles/${id}`, undefined, root.cookie)).status).toBe(204);
  });
});

describe('the staff list', () => {
  it('shows the school roles of this school, dormant or not', async () => {
    const owner = await admin('school_owner');
    await admin('school_owner', B);
    const list = await (
      await call('GET', `/admin/schools/${A}/staff`, undefined, owner.cookie)
    ).json<{ staff: Record<string, unknown>[] }>();
    expect(list.staff).toEqual([
      {
        id: owner.grant,
        userId: owner.id,
        name: owner.email.split('@')[0],
        email: owner.email,
        role: 'school_owner',
        createdAt: expect.any(Number) as number,
        dormant: false,
      },
    ]);
    const res = await app.request(`${API}/admin/schools/${A}/staff`, { headers: { Cookie: root.cookie } }, env);
    expect(res.status).toBe(200);
    // platform administrators still see these grants in their own list
    const all = await (await call('GET', '/admin/staff?role=school_owner', undefined, root.cookie)).json<{ staff: { id: string }[] }>();
    expect(all.staff.map((s) => s.id)).toContain(owner.grant);
  });

  it('costs the same statements however many administrators there are', async () => {
    const owner = await admin('school_owner');
    const count = async () => {
      let sent = 0;
      setQueryProbe({
        query: () => {
          sent++;
        },
        batch: () => undefined,
      });
      expect((await call('GET', `/admin/schools/${A}/staff`, undefined, owner.cookie)).status).toBe(200);
      setQueryProbe(undefined);
      return sent;
    };
    const one = await count();
    for (let i = 0; i < 5; i++) await admin('school_it');
    for (let i = 0; i < 3; i++) await invite(owner.cookie, `ss-many${++n}@example.com`);
    expect(await count()).toBe(one);
    // the session, the grants, the list
    expect(one).toBeLessThanOrEqual(3);
  });
});

describe('the account’s life', () => {
  it('lets the last owner delete the account; invitations stay', async () => {
    const owner = await admin('school_owner');
    await invite(owner.cookie, 'ss-stays@example.com');
    expect((await call('DELETE', '/me', undefined, owner.cookie)).status).toBe(204);
    expect(await roleRows()).toEqual([]);
    expect(await inviteRows()).toHaveLength(1);
  });

  it('deletes an account that accepted an invitation', async () => {
    const owner = await admin('school_owner');
    const to = await signedIn('gone');
    await invite(owner.cookie, to.email);
    expect((await accept(linkTo(to.email), to.cookie)).status).toBe(200);
    expect((await call('DELETE', '/me', undefined, to.cookie)).status).toBe(204);
    expect((await inviteRows())[0]?.accepted_by).toBe(to.id);
  });

  it('drops the school grants of a merged account, as other grants', async () => {
    const from = await admin('school_owner');
    const to = await signedIn('keep');
    const res = await call('POST', '/me/merge', { merge_token: await issueMergeToken(env, to.id, from.id) }, to.cookie);
    expect(res.status).toBe(200);
    expect(await roleRows()).toEqual([]);
  });

  it('removes invitations 30 days after they expired or were accepted', async () => {
    const add = async (id: string, expiresAt: number, acceptedAt: number | null) => {
      await d1
        .prepare(
          "INSERT INTO staff_invites (id, email, role, school_id, token_hash, created_at, sent_at, expires_at, accepted_at) VALUES (?, ?, 'school_it', ?, 'h', 1, 1, ?, ?)",
        )
        .bind(id, `${id}@example.com`, A, expiresAt, acceptedAt)
        .run();
    };
    const now = Date.now();
    await add('old-expired', now - 31 * DAY, null);
    await add('new-expired', now - 29 * DAY, null);
    await add('old-accepted', now - 40 * DAY, now - 31 * DAY);
    await add('new-accepted', now - 40 * DAY, now - 29 * DAY);
    await add('open', now + DAY, null);
    await cleanup(env);
    expect((await inviteRows()).map((r) => r.id).sort()).toEqual(['new-accepted', 'new-expired', 'open']);
  });
});
