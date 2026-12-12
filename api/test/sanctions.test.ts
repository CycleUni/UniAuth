/** Platform sanctions (docs/08 §C, decisions C0-C5): create / lift / expire, events by transition, sign-in refusal, privacy, permissions. */
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Standing } from '../src/rpc/types';
import {
  BAN_REVIEW_INTERVAL,
  createSanction,
  DELETED_ACCOUNT_SANCTION_RETENTION,
  liftSanction,
  listBansDueForReview,
  listSanctions,
  purgeEndedSanctions,
  SANCTION_RETENTION,
  settleExpired,
} from '../src/services/sanctions';
import { books, call, captureEvents, data, login, post, putRole, seedUser, stubTurnstile, versionOf } from './helpers';

const PW = 'right-password';
const INTERNAL = 'INTERNAL-NOTE-do-not-leak-7731';
let n = 0;
async function person(label = 'u') {
  const email = `${label}${++n}@sanctions.test`;
  const id = await seedUser({ email, password: PW });
  await env.UNIAUTH_DB.prepare(
    "INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, 'unibooks', 1, 1), (?, 'unicou', 1, 1)",
  )
    .bind(id, id)
    .run();
  return { id, email };
}
let admin: { id: string; cookie: string };
let support: { id: string; cookie: string };
let auditor: { id: string; cookie: string };
let events: ReturnType<typeof captureEvents>;

beforeAll(async () => {
  stubTurnstile();
  const a = await person('admin');
  await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(a.id).run();
  admin = { id: a.id, cookie: await login(a.email, PW) };
  const s = await person('support');
  await putRole(s.id, 'user_support');
  support = { id: s.id, cookie: await login(s.email, PW) };
  const u = await person('auditor');
  await putRole(u.id, 'auditor');
  auditor = { id: u.id, cookie: await login(u.email, PW) };
});
beforeEach(() => {
  stubTurnstile();
  events = captureEvents();
});
afterEach(() => vi.restoreAllMocks());

const ban = (id: string, extra: Record<string, unknown> = {}, cookie = admin.cookie) =>
  call(
    'POST',
    `/admin/users/${id}/sanctions`,
    { kind: 'ban', reasonCode: 'harassment', publicNote: 'Repeated harassment of other members.', internalNote: INTERNAL, ...extra },
    cookie,
  );
const suspend = (id: string, hours = 24, extra: Record<string, unknown> = {}, cookie = admin.cookie) =>
  call(
    'POST',
    `/admin/users/${id}/sanctions`,
    { kind: 'suspension', reasonCode: 'spam', publicNote: 'Spam listings.', expiresAt: Date.now() + hours * 3_600_000, ...extra },
    cookie,
  );
const lift = (sanctionId: string, cookie = admin.cookie) =>
  call('POST', `/admin/sanctions/${sanctionId}/lift`, { reason: 'appeal accepted' }, cookie);
const idOf = async (res: Response) => (await res.json<{ id: string }>()).id;
const standing = async (id: string) => data(await books().getStanding({ userId: id })) as Standing;
const active = async (id: string) =>
  (await env.UNIAUTH_DB.prepare('SELECT is_active AS a FROM users WHERE id = ?').bind(id).first<{ a: number }>())?.a;

describe('imposing a sanction', () => {
  it('a ban switches the account off, ends sessions, bumps tokenVersion, audits without notes and tells the products', async () => {
    const u = await person();
    const theirs = await login(u.email, PW);
    const tv = (await standing(u.id)).tokenVersion;
    const res = await ban(u.id);
    expect(res.status).toBe(201);
    expect(await active(u.id)).toBe(0);
    expect((await call('GET', '/me', undefined, theirs)).status).toBe(401);
    const s = await standing(u.id);
    expect(s).toMatchObject({
      status: 'locked',
      restriction: {
        kind: 'ban',
        reasonCode: 'harassment',
        publicNote: 'Repeated harassment of other members.',
        expiresAt: null,
        appealUrl: null,
      },
    });
    expect(s.tokenVersion).toBe(tv + 1);
    expect(events.books).toMatchObject([{ type: 'account.locked', userId: u.id, standing: { status: 'locked', version: s.version } }]);
    expect(events.cou).toHaveLength(1);
    const audit = await (
      await call('GET', `/admin/audit?target=${u.id}`, undefined, admin.cookie)
    ).json<{ events: { action: string; detail: Record<string, unknown> }[] }>();
    expect(audit.events[0]).toMatchObject({ action: 'admin.sanction_created', detail: { kind: 'ban', reasonCode: 'harassment' } });
    expect(JSON.stringify(audit)).not.toContain(INTERNAL);
    expect(JSON.stringify(audit)).not.toContain('Repeated harassment');
  });

  it('sign-in is refused AFTER the credentials are right, with the public reason; a wrong password learns nothing', async () => {
    const u = await person();
    await ban(u.id, { appealUrl: 'https://help.example.com/appeal' });
    const right = await post('/auth/login', { email: u.email, password: PW, turnstile: 'ok' });
    expect(right.status).toBe(403);
    expect(await right.json()).toEqual({
      error: {
        code: 'auth.errAccountRestricted',
        kind: 'ban',
        reasonCode: 'harassment',
        publicNote: 'Repeated harassment of other members.',
        expiresAt: null,
        appealUrl: 'https://help.example.com/appeal',
      },
    });
    const wrong = await post('/auth/login', { email: u.email, password: 'wrong-password', turnstile: 'ok' });
    expect(await wrong.json()).toEqual({ error: { code: 'auth.errInvalidCredentials' } });
    // The product RPC says the same (extra is structured data for the product's own screen).
    const rpc = await books().signInWithPassword({ email: u.email, password: PW, turnstileToken: 'ok' });
    expect(rpc).toMatchObject({ ok: false, code: 'auth.errAccountRestricted', extra: { kind: 'ban', reasonCode: 'harassment' } });
  });

  it('a security lock shows the fixed generic text: no public note, whatever was typed', async () => {
    const u = await person();
    const bad = await call(
      'POST',
      `/admin/users/${u.id}/sanctions`,
      { kind: 'security_lock', reasonCode: 'security', publicNote: 'x' },
      admin.cookie,
    );
    expect(bad.status).toBe(400);
    expect((await call('POST', `/admin/users/${u.id}/lock`, { reason: INTERNAL }, admin.cookie)).status).toBe(204);
    const res = await post('/auth/login', { email: u.email, password: PW, turnstile: 'ok' });
    expect(await res.json()).toEqual({
      error: {
        code: 'auth.errAccountRestricted',
        kind: 'security_lock',
        reasonCode: 'security',
        publicNote: null,
        expiresAt: null,
        appealUrl: null,
      },
    });
    expect((await standing(u.id)).restriction).toMatchObject({ kind: 'security_lock', publicNote: null });
  });

  it('validates the kinds: suspension needs a future end, ban none, public note required, "security" is for locks only', async () => {
    const u = await person();
    const post1 = (body: Record<string, unknown>) => call('POST', `/admin/users/${u.id}/sanctions`, body, admin.cookie);
    expect((await post1({ kind: 'ban', reasonCode: 'tos' })).status).toBe(400); // no public note
    expect((await post1({ kind: 'ban', reasonCode: 'security', publicNote: 'x' })).status).toBe(400);
    expect((await post1({ kind: 'ban', reasonCode: 'tos', publicNote: 'x', expiresAt: Date.now() + 1e9 })).status).toBe(400);
    expect((await post1({ kind: 'suspension', reasonCode: 'tos', publicNote: 'x' })).status).toBe(400);
    expect((await post1({ kind: 'suspension', reasonCode: 'tos', publicNote: 'x', expiresAt: Date.now() - 1000 })).status).toBe(400);
    expect(
      (await post1({ kind: 'suspension', reasonCode: 'tos', publicNote: 'x', expiresAt: Date.now() + 10 * 365 * 86_400_000 })).status,
    ).toBe(400);
    expect((await post1({ kind: 'ban', reasonCode: 'nonsense', publicNote: 'x' })).status).toBe(400);
    expect((await post1({ kind: 'ban', reasonCode: 'tos', publicNote: 'x', appealUrl: 'http://insecure.example.com' })).status).toBe(400);
    expect(await active(u.id)).toBe(1);
  });
});

describe('events follow the transition, one per action', () => {
  it('ok → locked is account.locked; another one while locked is sanction.created; one lifted is sanction.lifted; the last is account.unlocked', async () => {
    const u = await person();
    const v0 = await versionOf(u.id);
    const b = await idOf(await ban(u.id));
    const s = await idOf(await suspend(u.id));
    expect((await lift(s)).status).toBe(204);
    expect((await lift(b)).status).toBe(204);
    const types = events.books.map((e) => e.type);
    expect(types).toEqual(['account.locked', 'sanction.created', 'sanction.lifted', 'account.unlocked']);
    expect(events.cou.map((e) => e.type)).toEqual(types);
    expect(events.books[1]).toMatchObject({ sanctionId: s, kind: 'suspension' });
    expect(events.books[2]).toMatchObject({ sanctionId: s });
    // Every event carries a snapshot whose version is strictly newer than the one before it (the consumer's gate).
    const versions = events.books.map((e) => (e.standing as Standing).version);
    expect(versions[0]).toBeGreaterThan(v0);
    for (let i = 1; i < versions.length; i++) expect(versions[i]).toBeGreaterThan(versions[i - 1] as number);
    // The snapshots say what is true after each step.
    expect(events.books.map((e) => (e.standing as Standing).status)).toEqual(['locked', 'locked', 'locked', 'ok']);
    expect((events.books[2]?.standing as Standing).restriction?.kind).toBe('ban');
    expect(await active(u.id)).toBe(1);
    expect((await login(u.email, PW)).length).toBeGreaterThan(0);
  });

  it('the old unlock shortcut lifts security locks only; with a ban in force it says so and the account stays locked', async () => {
    const u = await person();
    await call('POST', `/admin/users/${u.id}/lock`, { reason: 'phishing' }, admin.cookie);
    await ban(u.id);
    events.clear();
    const res = await call('POST', `/admin/users/${u.id}/unlock`, undefined, admin.cookie);
    expect(res.status).toBe(204); // the lock WAS lifted (the ban remains)
    expect(events.books.map((e) => e.type)).toEqual(['sanction.lifted']);
    expect(await active(u.id)).toBe(0);
    expect((await call('POST', `/admin/users/${u.id}/unlock`, undefined, admin.cookie)).status).toBe(409); // nothing left for it to lift
    expect((await standing(u.id)).restriction?.kind).toBe('ban');
  });

  it('unlocking an old-style lock (no sanction row) works and tells the products account.unlocked', async () => {
    const u = await person();
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(u.id).run();
    events.clear();
    expect((await call('POST', `/admin/users/${u.id}/unlock`, undefined, admin.cookie)).status).toBe(204);
    expect(events.books).toMatchObject([{ type: 'account.unlocked', standing: { status: 'ok' } }]);
  });

  it('lifting twice is a conflict; an unknown sanction is not found', async () => {
    const u = await person();
    const b = await idOf(await ban(u.id));
    expect((await lift(b)).status).toBe(204);
    expect((await lift(b)).status).toBe(409);
    expect((await lift('nope')).status).toBe(404);
  });
});

describe('several sanctions at once', () => {
  it('the snapshot shows the most severe kind, and an end only when every sanction in force ends', async () => {
    const a = await person();
    await suspend(a.id, 2);
    await call('POST', `/admin/users/${a.id}/lock`, { reason: 'x' }, admin.cookie);
    // suspension + lock: the lock has no end, so the product must NOT lift by its own clock.
    expect((await standing(a.id)).restriction).toMatchObject({ kind: 'suspension', expiresAt: null });

    const b = await person();
    const e1 = Date.now() + 2 * 3_600_000;
    const e2 = Date.now() + 5 * 3_600_000;
    await suspend(b.id, 0, { expiresAt: e1 });
    await suspend(b.id, 0, { expiresAt: e2 });
    expect((await standing(b.id)).restriction).toMatchObject({ kind: 'suspension', expiresAt: e2 });

    const c = await person();
    await suspend(c.id, 2);
    await ban(c.id);
    expect((await standing(c.id)).restriction).toMatchObject({ kind: 'ban', expiresAt: null });
  });

  it('lifting one of two keeps the account locked; the sessions stay ended', async () => {
    const u = await person();
    const b = await idOf(await ban(u.id));
    const s = await idOf(await suspend(u.id));
    await lift(s);
    expect(await active(u.id)).toBe(0);
    expect((await post('/auth/login', { email: u.email, password: PW, turnstile: 'ok' })).status).toBe(403);
    await lift(b);
    expect(await active(u.id)).toBe(1);
  });
});

describe('expiry', () => {
  /** Make a suspension already over, as time passing would. */
  const endNow = (userId: string) =>
    env.UNIAUTH_DB.prepare('UPDATE account_sanctions SET starts_at = 1, expires_at = ? WHERE user_id = ? AND kind = ?')
      .bind(Date.now() - 1000, userId, 'suspension')
      .run();

  it('an ended suspension reads as ok at once, without any event, and the account is switched back on at sign-in or by the cron', async () => {
    const u = await person();
    await suspend(u.id);
    await endNow(u.id);
    events.clear();
    expect((await standing(u.id)).status).toBe('ok'); // by the clock, before anyone settled it
    expect(await active(u.id)).toBe(0); // the flag is still off: settling is lazy
    // sign-in settles it
    expect((await login(u.email, PW)).length).toBeGreaterThan(0);
    expect(await active(u.id)).toBe(1);
    expect(events.all).toEqual([]);
    const audit = await env.UNIAUTH_DB.prepare(
      "SELECT actor_kind, detail_json FROM audit_events WHERE target_id = ? AND action = 'admin.sanction_expired'",
    )
      .bind(u.id)
      .all();
    expect(audit.results).toEqual([{ actor_kind: 'system', detail_json: '{"kind":"suspension"}' }]);

    const w = await person();
    await suspend(w.id);
    await endNow(w.id);
    events.clear();
    expect(await settleExpired(env)).toBeGreaterThanOrEqual(1);
    expect(await active(w.id)).toBe(1);
    expect(events.all).toEqual([]);
    expect(await settleExpired(env)).toBe(0); // idempotent
  });

  it('a suspension still running stays in force; the version goes up when it ends (for the products that ask)', async () => {
    const u = await person();
    await suspend(u.id);
    const running = await standing(u.id);
    expect(await settleExpired(env)).toBe(0);
    expect(await active(u.id)).toBe(0);
    await endNow(u.id);
    await settleExpired(env);
    expect((await standing(u.id)).version).toBeGreaterThan(running.version);
  });

  it('ended sanctions are deleted two years after they ended, not before; sanctions in force never', async () => {
    const u = await person();
    const old = await idOf(await ban(u.id));
    const recent = await idOf(await ban(u.id));
    const open = await idOf(await ban(u.id));
    await lift(old);
    await lift(recent);
    const d = 86_400_000;
    await env.UNIAUTH_DB.prepare('UPDATE account_sanctions SET lifted_at = ? WHERE id = ?')
      .bind(Date.now() - 731 * d, old)
      .run();
    await env.UNIAUTH_DB.prepare('UPDATE account_sanctions SET lifted_at = ? WHERE id = ?')
      .bind(Date.now() - 700 * d, recent)
      .run();
    expect(await purgeEndedSanctions(env)).toBeGreaterThanOrEqual(1);
    const left = (await listSanctions(env, u.id)).map((s) => s.id).sort();
    expect(left).toEqual([recent, open].sort());
  });
});

describe("retention of a deleted account's sanctions (1 year after the later of deletion and end) and permanent-ban review", () => {
  const d = 86_400_000;
  const db = env.UNIAUTH_DB;
  const mkBan = async (userId: string) =>
    (await createSanction(env, admin.id, userId, { kind: 'ban', reasonCode: 'harassment', publicNote: 'x', internalNote: INTERNAL })).id;
  let reviewer: { id: string; cookie: string }; // its own 60-a-minute budget: the shared administrator spends it elsewhere
  beforeAll(async () => {
    stubTurnstile();
    const r = await person('reviewer');
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(r.id).run();
    reviewer = { id: r.id, cookie: await login(r.email, PW) };
  });
  const rowsOf = async (id: string) =>
    (await db.prepare('SELECT id FROM account_sanctions WHERE user_id = ?').bind(id).all<{ id: string }>()).results.map((r) => r.id).sort();

  it('named constants: 2 years for an account that exists, 1 year once it is deleted', () => {
    expect(SANCTION_RETENTION).toBe(730 * d);
    expect(DELETED_ACCOUNT_SANCTION_RETENTION).toBe(365 * d);
    expect(BAN_REVIEW_INTERVAL).toBe(730 * d);
  });

  it("a deleted account's sanctions go 1 year after the LATER of deletion and end; accounts that exist keep 2 years", async () => {
    const gone = await person();
    const a = await mkBan(gone.id); // ended long before the deletion
    const b = await mkBan(gone.id); // still in force at deletion: deleteAccount ends it (account_deleted)
    await liftSanction(env, admin.id, a, 'test');
    const exists = await person();
    const e = await mkBan(exists.id);
    await liftSanction(env, admin.id, e, 'test');
    const now = Date.now();
    await db
      .prepare('UPDATE account_sanctions SET lifted_at = ? WHERE id = ?')
      .bind(now - 800 * d, a)
      .run();
    // Deleted 300 days ago: A ended 800 days ago (the later is the deletion: 300 days, kept), B ended with the deletion (kept).
    await db
      .prepare('UPDATE users SET deleted_at = ?, is_active = 0 WHERE id = ?')
      .bind(now - 300 * d, gone.id)
      .run();
    await db
      .prepare("UPDATE account_sanctions SET lifted_at = ?, lift_reason = 'account_deleted' WHERE id = ?")
      .bind(now - 300 * d, b)
      .run();
    await db
      .prepare('UPDATE account_sanctions SET lifted_at = ? WHERE id = ?')
      .bind(now - 400 * d, e)
      .run(); // exists: 400 < 730, kept
    await purgeEndedSanctions(env);
    expect(await rowsOf(gone.id)).toEqual([a, b].sort());
    expect(await rowsOf(exists.id)).toEqual([e]);
    // Deleted 366 days ago: both gone, whatever the end date was.
    await db
      .prepare('UPDATE users SET deleted_at = ? WHERE id = ?')
      .bind(now - 366 * d, gone.id)
      .run();
    await db
      .prepare('UPDATE account_sanctions SET lifted_at = ? WHERE id = ?')
      .bind(now - 366 * d, b)
      .run();
    await purgeEndedSanctions(env);
    expect(await rowsOf(gone.id)).toEqual([]);
    expect(await rowsOf(exists.id)).toEqual([e]); // still there: 1 year does not apply to an account that exists
    await db
      .prepare('UPDATE account_sanctions SET lifted_at = ? WHERE id = ?')
      .bind(now - 731 * d, e)
      .run();
    await purgeEndedSanctions(env);
    expect(await rowsOf(exists.id)).toEqual([]);
  });

  it('a deletion less than a year ago keeps the rows even when the sanction ended more than a year before it', async () => {
    const gone = await person();
    const a = await mkBan(gone.id);
    await liftSanction(env, admin.id, a, 'test');
    const now = Date.now();
    await db
      .prepare('UPDATE account_sanctions SET lifted_at = ? WHERE id = ?')
      .bind(now - 500 * d, a)
      .run();
    await db
      .prepare('UPDATE users SET deleted_at = ?, is_active = 0 WHERE id = ?')
      .bind(now - 10 * d, gone.id)
      .run();
    await purgeEndedSanctions(env);
    expect(await rowsOf(gone.id)).toEqual([a]);
  });

  it('a permanent ban is due for review 2 years after it started or was last reviewed; reviewing it records reviewed_at and an audit row', async () => {
    const u = await person();
    const id = await mkBan(u.id);
    const now = Date.now();
    const due = async () => (await listBansDueForReview(env)).map((x) => x.id);
    expect(await due()).not.toContain(id);
    await db
      .prepare('UPDATE account_sanctions SET starts_at = ? WHERE id = ?')
      .bind(now - 731 * d, id)
      .run();
    expect(await due()).toContain(id);
    const listed = await (
      await call('GET', '/admin/sanctions/review-due', undefined, reviewer.cookie)
    ).json<{
      bans: { id: string; email: string; reviewedAt: number | null }[];
    }>();
    expect(listed.bans.find((x) => x.id === id)).toMatchObject({ email: u.email, reviewedAt: null });
    const v = await versionOf(u.id);
    events.all.length = 0;
    expect((await call('POST', `/admin/sanctions/${id}/review`, undefined, reviewer.cookie)).status).toBe(204);
    expect(await due()).not.toContain(id);
    expect(await versionOf(u.id)).toBe(v); // not a standing change
    expect(events.all).toEqual([]);
    expect((await listSanctions(env, u.id))[0]?.reviewedAt).toBeGreaterThan(now - 5000);
    const audit = JSON.stringify(
      await (await call('GET', `/admin/audit?target=${u.id}&action=admin.sanction_reviewed`, undefined, reviewer.cookie)).json(),
    );
    expect(audit).toContain('admin.sanction_reviewed');
    expect(audit).not.toContain(INTERNAL);
    // 731 days after the review it is due again.
    await db
      .prepare('UPDATE account_sanctions SET reviewed_at = ? WHERE id = ?')
      .bind(now - 731 * d, id)
      .run();
    expect(await due()).toContain(id);
  });

  it('only bans in force are reviewable; the list needs users.ban; suspensions, lifted bans and deleted accounts never appear', async () => {
    const u = await person();
    const s = (
      await createSanction(env, admin.id, u.id, {
        kind: 'suspension',
        reasonCode: 'spam',
        publicNote: 'x',
        expiresAt: Date.now() + 86_400_000,
      })
    ).id;
    expect((await call('POST', `/admin/sanctions/${s}/review`, undefined, reviewer.cookie)).status).toBe(409);
    const w = await person();
    const b = await mkBan(w.id);
    await liftSanction(env, admin.id, b, 'test');
    expect((await call('POST', `/admin/sanctions/${b}/review`, undefined, reviewer.cookie)).status).toBe(409);
    expect((await call('POST', '/admin/sanctions/nope/review', undefined, reviewer.cookie)).status).toBe(404);
    expect((await call('GET', '/admin/sanctions/review-due', undefined, auditor.cookie)).status).toBe(403);
    expect((await call('POST', `/admin/sanctions/${b}/review`, undefined, auditor.cookie)).status).toBe(403);
    expect((await call('GET', '/admin/sanctions/review-due', undefined, support.cookie)).status).toBe(200);
  });
});

describe('privacy', () => {
  it('the internal note appears in the staff list only: not in getStanding, events, the sign-in refusal or the audit trail', async () => {
    const u = await person();
    await ban(u.id);
    await call('POST', `/admin/users/${u.id}/lock`, { reason: INTERNAL }, admin.cookie);
    const outputs = [
      JSON.stringify(await books().getStanding({ userId: u.id })),
      JSON.stringify(await books().checkSession({ userId: u.id })),
      JSON.stringify(events.all),
      JSON.stringify(await (await post('/auth/login', { email: u.email, password: PW, turnstile: 'ok' })).json()),
      JSON.stringify(await books().signInWithPassword({ email: u.email, password: PW, turnstileToken: 'ok' })),
      JSON.stringify(await (await call('GET', `/admin/audit?target=${u.id}`, undefined, admin.cookie)).json()),
    ];
    for (const o of outputs) expect(o).not.toContain(INTERNAL);
    // The user detail, as the raw response text: neither the note nor free text in lock_reason, for any staff member.
    for (const who of [admin, support, auditor]) {
      const raw = await (await call('GET', `/admin/users/${u.id}`, undefined, who.cookie)).text();
      expect(raw).not.toContain(INTERNAL);
      expect(raw).not.toContain('INTERNAL-NOTE');
    }
    const staffView = await (
      await call('GET', `/admin/users/${u.id}/sanctions`, undefined, admin.cookie)
    ).json<{ sanctions: { internalNote: string | null }[] }>();
    expect(staffView.sanctions.map((s) => s.internalNote)).toContain(INTERNAL);
    // Read-only staff (an auditor) see the sanction but never the internal note.
    const readOnly = await (
      await call('GET', `/admin/users/${u.id}/sanctions`, undefined, auditor.cookie)
    ).json<{ sanctions: { internalNote: string | null }[] }>();
    expect(readOnly.sanctions.length).toBeGreaterThan(0);
    expect(JSON.stringify(readOnly)).not.toContain(INTERNAL);
  });
});

describe('users.lock_reason', () => {
  it('holds only the reason code after a sanction with an internal note, and is cleared when the sanction is lifted', async () => {
    const u = await person();
    const id = await idOf(await ban(u.id));
    const reason = async () =>
      (await env.UNIAUTH_DB.prepare('SELECT lock_reason AS r FROM users WHERE id = ?').bind(u.id).first<{ r: string | null }>())?.r;
    expect(await reason()).toBe('harassment');
    const raw = await (await call('GET', `/admin/users/${u.id}`, undefined, auditor.cookie)).text();
    expect(raw).not.toContain(INTERNAL);
    expect(await (await call('GET', `/admin/users/${u.id}`, undefined, auditor.cookie)).json()).toMatchObject({
      user: { lock_reason: 'harassment' },
    });
    expect((await lift(id)).status).toBe(204);
    expect(await reason()).toBeNull();
    // The old lock shortcut puts the operator's text in the internal note, never in lock_reason.
    const v = await person();
    await call('POST', `/admin/users/${v.id}/lock`, { reason: INTERNAL }, admin.cookie);
    expect((await env.UNIAUTH_DB.prepare('SELECT lock_reason AS r FROM users WHERE id = ?').bind(v.id).first<{ r: string }>())?.r).toBe(
      'security',
    );
    expect(await (await call('GET', `/admin/users/${v.id}`, undefined, auditor.cookie)).text()).not.toContain(INTERNAL);
  });
});

describe('who may do what', () => {
  it('user_support may ban, suspend and lift (users.ban); an auditor and an ordinary account may not', async () => {
    const u = await person();
    const b = await idOf(await ban(u.id, {}, support.cookie));
    expect((await lift(b, support.cookie)).status).toBe(204);
    const v = await person();
    expect((await ban(v.id, {}, auditor.cookie)).status).toBe(403);
    const plain = await login((await person('plain')).email, PW);
    expect((await ban(v.id, {}, plain)).status).toBe(403);
    expect((await call('GET', `/admin/users/${v.id}/sanctions`, undefined, plain)).status).toBe(403);
    expect(await active(v.id)).toBe(1);
  });

  it('staff accounts need staff.manage (a platform administrator); nobody can sanction themselves', async () => {
    const staff = await person('staffer');
    await putRole(staff.id, 'unibooks_admin');
    expect((await ban(staff.id, {}, support.cookie)).status).toBe(403);
    expect((await call('POST', `/admin/users/${staff.id}/lock`, { reason: 'x' }, support.cookie)).status).toBe(403);
    expect((await ban(staff.id, {}, admin.cookie)).status).toBe(201);
    // a locked staff member has no powers: the snapshot is empty
    expect((await standing(staff.id)).staff.roles).toEqual([]);
    // lifting also needs staff.manage for staff accounts
    const sid = (await listSanctions(env, staff.id))[0]?.id ?? '';
    expect((await lift(sid, support.cookie)).status).toBe(403);
    expect((await lift(sid, admin.cookie)).status).toBe(204);
    expect((await standing(staff.id)).staff.roles).toHaveLength(1);
    expect((await ban(admin.id, {}, admin.cookie)).status).toBe(409);
    expect(
      (await call('POST', `/admin/users/${admin.id}/sanctions`, { kind: 'security_lock', reasonCode: 'security' }, admin.cookie)).status,
    ).toBe(409);
  });

  it('never leaves UniAuth without an administrator, whoever asks', async () => {
    const sole = await person('sole');
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(sole.id).run();
    // every other administrator out of the way
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 0 WHERE is_platform_admin = 1 AND id != ?').bind(sole.id).run();
    await expect(createSanction(env, 'someone-else', sole.id, { kind: 'ban', reasonCode: 'tos', publicNote: 'x' })).rejects.toMatchObject({
      code: 'admin.errLastPlatformAdmin',
    });
    expect(await active(sole.id)).toBe(1);
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(admin.id).run();
  });
});
