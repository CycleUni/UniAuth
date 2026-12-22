import { env } from 'cloudflare:workers';
import postgres from 'postgres';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY } from '../src/lib/time';
import { issueMergeToken, requestMerge } from '../src/services/merge';
import { deleteAccount } from '../src/services/profile';
import { createSanction, liftSanction, unlockUser } from '../src/services/sanctions';
import { approveStudentIdRequest, rejectStudentIdRequest, revokeSchoolVerification } from '../src/services/school-review';
import { declareSchool, unbindSchoolVerification } from '../src/services/school-verification';
import { importSchools } from '../src/services/schools';
import { grantRole, revokeGrant } from '../src/services/staff';
import { seedUser } from './helpers';
import { d1 } from './pg';

// The queues refuse every send (the fast path cannot help): whatever is in event_outbox afterwards was written by the batch that changed
// the state, one row per product that must hear, and nothing is there for a change that did not happen. (docs: events.ts, the outbox)
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const q of [env.UNIAUTH_EVENTS_UNIBOOKS, env.UNIAUTH_EVENTS_UNICOU]) vi.spyOn(q, 'send').mockRejectedValue(new Error('down'));
});
afterEach(() => vi.restoreAllMocks());

type Row = { id: string; product: string; payload: string };
const typeOf = (payload: string): string => {
  const p = JSON.parse(payload) as { type?: string; draft?: { type: string } };
  return p.draft?.type ?? p.type ?? '?';
};
/** The (type, product) pairs of the outbox rows that mention this person, then forgets them. */
async function outbox(userId: string): Promise<string[]> {
  const rows = (
    await d1
      .prepare('SELECT id, product, payload FROM event_outbox WHERE payload LIKE ? ORDER BY id, product')
      .bind(`%${userId}%`)
      .all<Row>()
  ).results;
  await d1.prepare('DELETE FROM event_outbox WHERE payload LIKE ?').bind(`%${userId}%`).run();
  return rows.map((r) => `${typeOf(r.payload)}:${r.product}`).sort();
}

let n = 0;
async function person(products: string[] = ['unibooks', 'unicou']) {
  const id = await seedUser({ email: `intent${++n}@example.com`, password: 'right-password' });
  for (const p of products)
    await d1.prepare('INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, 1, 2)').bind(id, p).run();
  return id;
}
const session = (userId: string) => ({ userId, sidHash: 'x', authTime: Date.now(), amr: ['pwd' as const] });
const ban = { kind: 'ban' as const, reasonCode: 'harassment' as const, publicNote: 'x' };
const lock = { kind: 'security_lock' as const, reasonCode: 'security' as const };

beforeAll(async () => {
  await importSchools(env, [{ name: 'NTU University', email_domain: 'ntu.edu.tw', region: 'TW', code: 'NTU', city: 'TPE' }], true);
});

describe('events written by the batch that changes the state (the Worker dies before publishing)', () => {
  it('liftSanction: account.unlocked when it reopened the account, sanction.lifted when another sanction keeps it closed', async () => {
    const admin = await person([]);
    const u = await person();
    await createSanction(env, admin, u, ban);
    await outbox(u);
    const { id } = (await d1.prepare('SELECT id FROM account_sanctions WHERE user_id = ?').bind(u).first<{ id: string }>()) ?? { id: '' };
    await liftSanction(env, admin, id, 'ok');
    expect(await outbox(u)).toEqual(['account.unlocked:unibooks', 'account.unlocked:unicou']);

    // Two sanctions: lifting one leaves the account locked.
    await createSanction(env, admin, u, ban);
    await createSanction(env, admin, u, { ...ban, reasonCode: 'spam' });
    await outbox(u);
    const ids = (
      await d1.prepare('SELECT id FROM account_sanctions WHERE user_id = ? AND lifted_at IS NULL ORDER BY id').bind(u).all<{ id: string }>()
    ).results;
    await liftSanction(env, admin, ids[0]?.id ?? '', 'one');
    expect(await outbox(u)).toEqual(['sanction.lifted:unibooks', 'sanction.lifted:unicou']);

    // A second lift of the same sanction conflicts and writes no event.
    await expect(liftSanction(env, admin, ids[0]?.id ?? '', 'again')).rejects.toThrow();
    expect(await outbox(u)).toEqual([]);
  });

  it('unlockUser writes account.unlocked, or sanction.lifted while a ban keeps the account closed', async () => {
    const admin = await person([]);
    const u = await person();
    await createSanction(env, admin, u, lock);
    await outbox(u);
    await unlockUser(env, admin, u);
    expect(await outbox(u)).toEqual(['account.unlocked:unibooks', 'account.unlocked:unicou']);

    await createSanction(env, admin, u, lock);
    await createSanction(env, admin, u, ban);
    await outbox(u);
    await unlockUser(env, admin, u);
    expect(await outbox(u)).toEqual(['sanction.lifted:unibooks', 'sanction.lifted:unicou']);
  });

  it("grantRole and revokeGrant: staff.changed for the role's product only, none for a conflict", async () => {
    const admin = await person([]);
    const u = await person([]);
    const { id } = await grantRole(env, admin, { userId: u, role: 'unibooks_admin' });
    expect(await outbox(u)).toEqual(['staff.changed:unibooks']);
    await expect(grantRole(env, admin, { userId: u, role: 'unibooks_admin' })).rejects.toThrow();
    expect(await outbox(u)).toEqual([]);
    await revokeGrant(env, admin, id);
    expect(await outbox(u)).toEqual(['staff.changed:unibooks']);
    const { id: school } = await grantRole(env, admin, { userId: u, role: 'school_editor' });
    expect(await outbox(u)).toEqual([]); // a role of no product tells no product
    await revokeGrant(env, admin, school);
    expect(await outbox(u)).toEqual([]);
  });

  it('deleteAccount: account.deleted to the products that knew the person, staff.changed per product of a role', async () => {
    const admin = await person([]);
    const u = await person(['unibooks']);
    await grantRole(env, admin, { userId: u, role: 'unicou_admin' });
    await outbox(u);
    await deleteAccount(env, session(u));
    expect(await outbox(u)).toEqual(['account.deleted:unibooks', 'staff.changed:unicou']);
  });

  it.each([
    ['refuses the send: the event waits in the outbox', false],
    ['takes the send: it goes out at once and nothing is left', true],
  ])('deleteAccount: a product signed in to while the deletion starts hears it too; the queue %s', async (_n, up) => {
    const u = await person(['unibooks']);
    const send = vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send');
    if (up) {
      send.mockResolvedValue(undefined as never);
      vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockResolvedValue(undefined as never);
    }
    // The sign-in's transaction has written the product row but not committed when the deletion begins: no read before the
    // deletion's own transaction can see it.
    const signIn = postgres(env.UNIAUTH_DB.connectionString, { max: 1, fetch_types: false });
    let deletion: Promise<void> | undefined;
    try {
      await signIn.begin(async (tx) => {
        await tx`INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (${u}, 'unicou', 1, 2)`;
        deletion = deleteAccount(env, session(u));
        deletion.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
    } finally {
      await signIn.end();
    }
    await deletion;
    expect(await d1.prepare('SELECT client_id FROM user_products WHERE user_id = ?').bind(u).first()).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'account.deleted', userId: u }));
    expect(await outbox(u)).toEqual(up ? [] : ['account.deleted:unibooks', 'account.deleted:unicou']);
  });

  it('requestMerge: account.merged is written with the request', async () => {
    const keep = await person(['unibooks']);
    const gone = await person(['unibooks']);
    const token = await issueMergeToken(env, keep, gone);
    const res = await requestMerge(env, session(keep), token);
    expect(res.status).toBe('pending');
    expect(await outbox(keep)).toEqual(['account.merged:unibooks']);
  });

  it('school: declare, unbind, revoke, reject and approve write their events with the change', async () => {
    const admin = await person([]);
    const u = await person(['unibooks']);
    await declareSchool(env, 'unibooks', { userId: u, regionCode: 'TW', schoolId: 'TW-NTU' });
    expect(await outbox(u)).toEqual(['school.declared:unibooks']);
    await declareSchool(env, 'unibooks', { userId: u, regionCode: 'TW', schoolId: 'TW-NTU' }); // unchanged: no event
    expect(await outbox(u)).toEqual([]);

    const bind = async (v: string) =>
      d1
        .prepare(
          `INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, verified_at, expires_at, is_active, created_at, updated_at)
           VALUES (?, ?, 'TW', 'TW-NTU', ?, 'email', 100, ?, 1, 100, 100) ON CONFLICT (user_id, region_code) DO UPDATE SET is_active = 1, revoked_at = NULL`,
        )
        .bind(v, u, `${v}@ntu.edu.tw`, Date.now() + 365 * DAY)
        .run();
    await bind('sv-a');
    await unbindSchoolVerification(env, 'unibooks', { userId: u, regionCode: 'TW' });
    expect(await outbox(u)).toEqual(['school.verification_revoked:unibooks']);
    await expect(unbindSchoolVerification(env, 'unibooks', { userId: u, regionCode: 'TW' })).rejects.toThrow();
    expect(await outbox(u)).toEqual([]);

    await bind('sv-b');
    await revokeSchoolVerification(env, admin, 'sv-a', 'abuse', null);
    expect(await outbox(u)).toEqual(['school.verification_revoked:unibooks']);

    const request = async (status: string, k: number) => {
      const id = `rq-intent-${n}-${k}`;
      await d1
        .prepare(
          'INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)',
        )
        .bind(id, u, 'TW', 'TW-NTU', `S${n}${k}`, status)
        .run();
      return id;
    };
    await rejectStudentIdRequest(env, admin, await request('pending', 1), 'blurry', null);
    expect(await outbox(u)).toEqual(['school.student_id_decided:unibooks']);

    await approveStudentIdRequest(env, admin, await request('pending', 2), null);
    // declared school is unchanged (already NTU): verified + decided only
    expect((await outbox(u)).sort()).toEqual(['school.student_id_decided:unibooks', 'school.verified:unibooks']);
  });
});
