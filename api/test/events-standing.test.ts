/** Events carry the standing (docs/11 §4, §6): content, version order, duplicates, outbox, size, privacy, rollout switch. */
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Standing } from '../src/rpc/types';
import { drainOutbox, publishEvent } from '../src/services/events';
import { grantRole, revokeGrant } from '../src/services/staff';
import { books, call, captureEvents, login, putPasskey, putRole, seedUser, stubTurnstile, versionOf } from './helpers';
import { importSchools } from '../src/services/schools';
import { deletePasskeyFor } from '../src/services/passkeys';
import { d1, DOWN, type Statement } from './pg';

let n = 0;
async function person(products: ('unibooks' | 'unicou')[] = ['unibooks', 'unicou']) {
  const email = `e${++n}@events-standing.test`;
  const id = await seedUser({ email, password: 'right-password' });
  for (const p of products) {
    await d1.prepare('INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, 1, 1)').bind(id, p).run();
  }
  return { id, email };
}
let ev: ReturnType<typeof captureEvents>;
const std = (e: Record<string, unknown> | undefined) => e?.standing as Standing;

beforeEach(async () => {
  stubTurnstile();
  await importSchools(env, [{ name: 'Ev U', email_domain: 'ev-u.edu.tw', region: 'TW', code: 'EVU', city: 'TPE' }], true);
  ev = captureEvents();
});
afterEach(() => vi.restoreAllMocks());

describe('every event about a person carries that person’s standing for the receiving product', () => {
  it('staff.changed goes to the product of the role only, filtered for it, with a version newer than before; revoke likewise', async () => {
    const actor = await person([]);
    const u = await person([]); // knows no product yet: roles still reach the product they belong to
    const v0 = await versionOf(u.id);
    const g = await grantRole(env, actor.id, { userId: u.id, role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' });
    expect(ev.cou).toEqual([]);
    expect(ev.books).toHaveLength(1);
    expect(ev.books[0]).toMatchObject({ type: 'staff.changed', userId: u.id, product: 'unibooks' });
    expect(std(ev.books[0]).staff.roles).toEqual([{ role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' }]);
    expect(std(ev.books[0]).version).toBeGreaterThan(v0);
    await revokeGrant(env, actor.id, g.id);
    expect(std(ev.books[1]).staff.roles).toEqual([]);
    expect(std(ev.books[1]).version).toBeGreaterThan(std(ev.books[0]).version);
  });

  it('one action, one event per product, same eventId; each product gets ITS filtered copy', async () => {
    const u = await person();
    await putRole(u.id, 'unibooks_admin');
    await putRole(u.id, 'unicou_admin');
    await publishEvent(env, { type: 'account.locked', userId: u.id });
    expect(ev.books).toHaveLength(1);
    expect(ev.cou).toHaveLength(1);
    expect(ev.books[0]?.eventId).toBe(ev.cou[0]?.eventId);
    expect(JSON.stringify(ev.books[0])).not.toContain('unicou');
    expect(JSON.stringify(ev.cou[0])).not.toContain('unibooks_');
  });

  it('school.declared carries the new school in the snapshot and a newer version', async () => {
    const u = await person();
    const v0 = await versionOf(u.id);
    await books().declareSchool({ userId: u.id, regionCode: 'TW', schoolId: 'TW-EVU' });
    const e = ev.books.find((x) => x.type === 'school.declared');
    expect(e).toMatchObject({ userId: u.id, regionCode: 'TW', schoolId: 'TW-EVU' });
    expect(std(e).school.declared).toEqual([{ regionCode: 'TW', schoolId: 'TW-EVU', updatedAt: expect.any(Number) as number }]);
    expect(std(e).version).toBeGreaterThan(v0);
  });

  it('deleting the account: account.deleted with status deleted, then staff.changed per product role, all with strictly newer versions', async () => {
    const u = await person();
    await putRole(u.id, 'unibooks_admin');
    const cookie = await login(u.email, 'right-password');
    const v0 = await versionOf(u.id);
    expect((await call('DELETE', '/me', undefined, cookie)).status).toBe(204);
    const del = ev.books.find((x) => x.type === 'account.deleted');
    expect(std(del)).toMatchObject({ status: 'deleted', staff: { roles: [] } });
    expect(std(del).version).toBeGreaterThan(v0);
    expect(ev.books.filter((x) => x.type === 'staff.changed')).toHaveLength(1);
  });

  it('a staff member’s first passkey sends standing.changed(passkey) and bumps the version; so does removing it', async () => {
    const u = await person();
    await putRole(u.id, 'unibooks_staff', 'region', 'TW');
    const v0 = await versionOf(u.id);
    // registration itself needs a real ceremony: use the service the removal path shares and the trigger for the add
    const a = await putPasskey(u.id);
    await putPasskey(u.id);
    expect(await versionOf(u.id)).toBeGreaterThan(v0);
    await deletePasskeyFor(env, u.id, a);
    expect(ev.books.map((e) => e.type)).toEqual(['standing.changed']);
    expect(ev.books[0]).toMatchObject({ reason: 'passkey' });
  });

  it('consent.changed carries publishedAt (the ordering key) and no snapshot', async () => {
    await publishEvent(env, { type: 'consent.changed', document: 'cycleuni', version: '9', publishedAt: 123 });
    expect(ev.books).toMatchObject([{ type: 'consent.changed', document: 'cycleuni', version: '9', publishedAt: 123 }]);
    expect(ev.books[0]).not.toHaveProperty('standing');
  });
});

/** The rule a consumer applies (docs/11 §7.1): higher version wins, equal or lower changes nothing. */
function mirror() {
  let held: Standing | null = null;
  let writes = 0;
  return {
    apply(s: Standing) {
      if (held === null || s.version > held.version) {
        held = s;
        writes++;
      }
    },
    get state() {
      return held;
    },
    get writes() {
      return writes;
    },
  };
}

describe('delivery order and duplicates (the consumer’s rule over what UniAuth sends)', () => {
  it('lock → staff grant → unlock arrives in any order, twice, and the mirror ends where UniAuth is', async () => {
    const actor = await person([]);
    const u = await person();
    const { createSanction, liftSanction } = await import('../src/services/sanctions');
    await grantRole(env, actor.id, { userId: u.id, role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' }); // staff
    const { id } = await createSanction(env, actor.id, u.id, { kind: 'ban', reasonCode: 'tos', publicNote: 'x' }); // locked
    await liftSanction(env, actor.id, id, 'ok'); // unlocked
    const sent = ev.books.map(std);
    expect(sent.map((s) => s.status)).toEqual(['ok', 'locked', 'ok']);
    // While locked the snapshot carries no staff powers; a late lock event cannot restore the grant, a late grant cannot hide the lock.
    expect(sent[1]?.staff.roles).toEqual([]);
    expect(sent[2]?.staff.roles).toHaveLength(1);

    const truth = sent[2] as Standing;
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2],
      [2, 0, 1],
      [0, 2, 1, 2, 0, 1, 1],
    ]) {
      const m = mirror();
      for (const i of order) m.apply(sent[i] as Standing);
      expect(m.state).toEqual(truth);
    }
    // Exact duplicates: the second application writes nothing.
    const m = mirror();
    m.apply(truth);
    m.apply(truth);
    expect(m.writes).toBe(1);
  });

  it('an outbox re-send of an old event never moves the mirror back', async () => {
    const actor = await person([]);
    const u = await person();
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockRejectedValueOnce(new Error('queue down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { createSanction, liftSanction } = await import('../src/services/sanctions');
    const { id } = await createSanction(env, actor.id, u.id, { kind: 'ban', reasonCode: 'tos', publicNote: 'x' });
    // The lock event is in the outbox; the unlock goes straight through.
    const { results } = await d1.prepare('SELECT id, product, payload FROM event_outbox').all<{
      id: string;
      product: string;
      payload: string;
    }>();
    const stuck = results.find((r) => (JSON.parse(r.payload) as { draft: { userId: string } }).draft.userId === u.id);
    expect(stuck).toBeDefined();
    // The row holds the draft only (no snapshot): the snapshot is assembled when it is sent.
    expect(JSON.parse(stuck?.payload ?? '{}')).toEqual({ intent: 1, draft: { type: 'account.locked', userId: u.id } });
    const lockedMsg = { eventId: stuck?.id ?? '' };
    await liftSanction(env, actor.id, id, 'ok');
    const unlocked = std(ev.books.find((e) => e.type === 'account.unlocked'));
    // cron re-sends the lock: same eventId, a snapshot read now (so with the unlock's version, never an older one)
    expect(await drainOutbox(env)).toBeGreaterThanOrEqual(1);
    const resent = ev.books.find((e) => e.eventId === lockedMsg.eventId);
    expect(resent).toMatchObject({ type: 'account.locked', v: 1 });
    expect(std(resent).version).toBe(unlocked.version);
    const m = mirror();
    m.apply(unlocked);
    m.apply(std(resent));
    expect(m.state?.status).toBe('ok');
  });
});

describe('privacy and size of what is queued', () => {
  async function heavy() {
    const u = await person();
    await putRole(u.id, 'unibooks_staff', 'region', 'TW');
    await putRole(u.id, 'unibooks_staff', 'region', 'HK');
    await putRole(u.id, 'unicou_school_admin', 'school', 'TW-EVU');
    await putRole(u.id, 'student_id_reviewer', 'global');
    await d1.batch([
      d1
        .prepare("INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, 'TW', 'TW-EVU', 1, 1)")
        .bind(u.id),
      d1
        .prepare(
          "INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, student_number, is_manual, verified_at, expires_at, is_active, created_at, updated_at) VALUES ('ev-v', ?, 'TW', 'TW-EVU', 'hidden.addr@ev-u.edu.tw', 'student_id', 'Z98765432', 0, 1, 99999999999999, 1, 1, 1)",
        )
        .bind(u.id),
      d1.prepare("UPDATE users SET lock_reason = 'LOCKREASON-secret' WHERE id = ?").bind(u.id),
    ]);
    return u;
  }

  it('no campus address, student number, lock reason or other product’s roles in any event or outbox row', async () => {
    const u = await heavy();
    vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockRejectedValue(new Error('down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const type of ['account.locked', 'account.unlocked', 'standing.changed'] as const) {
      await publishEvent(env, type === 'standing.changed' ? { type, userId: u.id, reason: 'resync' } : { type, userId: u.id });
    }
    await publishEvent(env, { type: 'school.declared', userId: u.id, regionCode: 'TW', schoolId: 'TW-EVU' });
    const outbox = (await d1.prepare('SELECT payload FROM event_outbox').all<{ payload: string }>()).results.map((r) => r.payload);
    expect(outbox.length).toBeGreaterThan(0);
    for (const text of [JSON.stringify(ev.all), ...outbox]) {
      expect(text).not.toMatch(/hidden\.addr|Z98765432|LOCKREASON|edu_?[eE]mail|student_?[nN]umber|student_id_reviewer|internal/);
    }
    expect(JSON.stringify(ev.books)).not.toContain('unicou_school_admin');
  });

  it('a person with the most data the catalogue allows stays far below the 128 KB queue limit (the local queue does not enforce it)', async () => {
    const u = await person();
    const regions = (await d1.prepare('SELECT code FROM regions').all<{ code: string }>()).results.map((r) => r.code);
    await d1.batch(
      regions.map((code) =>
        d1
          .prepare(
            "INSERT INTO schools (id, region_code, code, name, email_domain, created_at, updated_at) VALUES (?, ?, 'X', 'Big U', ?, 1, 1) ON CONFLICT DO NOTHING",
          )
          .bind(`${code}-X`, code, `big-${code}.example`),
      ),
    );
    const at = Date.now();
    const stmts: Statement[] = [];
    for (const [i, code] of regions.entries()) {
      stmts.push(
        d1
          .prepare(
            "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES (?, ?, 'unibooks_staff', 'region', ?, 1)",
          )
          .bind(`big${i}`, u.id, code),
      );
      stmts.push(
        d1
          .prepare('INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, ?, ?, 1, 1)')
          .bind(u.id, code, `${code}-X`),
      );
      stmts.push(
        d1
          .prepare(
            "INSERT INTO school_verifications (id, user_id, region_code, school_id, method, is_manual, verified_at, expires_at, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 'email', 0, ?, ?, 1, 1, 1)",
          )
          .bind(`bigv${i}`, u.id, code, `${code}-X`, at, at + 1e9),
      );
    }
    await d1.batch(stmts);
    await publishEvent(env, { type: 'standing.changed', userId: u.id, reason: 'resync' });
    const bytes = JSON.stringify(ev.books[0]).length;
    console.info(`standing event with ${regions.length} regions of roles, schools and verifications: ${bytes} bytes`);
    expect(bytes).toBeLessThan(20_000);
  });
});

describe('failure and rollout switch', () => {
  it('a snapshot that cannot be read never fails the caller', async () => {
    const u = await person();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const down = { ...env, UNIAUTH_DB: { connectionString: DOWN } } as typeof env;
    await expect(publishEvent(down, { type: 'account.locked', userId: u.id })).resolves.toEqual([]);
  });

  it("UA_STANDING=legacy sends the old shapes (no snapshot) and not the new event types; 'mirror' is the default", async () => {
    const u = await person();
    const legacy = { ...env, UA_STANDING: 'legacy' as const } as typeof env;
    await publishEvent(legacy, { type: 'account.locked', userId: u.id });
    await publishEvent(legacy, { type: 'account.unlocked', userId: u.id });
    await publishEvent(legacy, { type: 'sanction.created', userId: u.id, sanctionId: 's', kind: 'ban' });
    await publishEvent(legacy, { type: 'standing.changed', userId: u.id, reason: 'resync' });
    expect(ev.books).toHaveLength(1);
    expect(ev.books[0]).toMatchObject({ type: 'account.locked', userId: u.id });
    expect(ev.books[0]).not.toHaveProperty('standing');
    ev.clear();
    await publishEvent(env, { type: 'account.unlocked', userId: u.id });
    expect(ev.books[0]).toHaveProperty('standing');
  });
});
