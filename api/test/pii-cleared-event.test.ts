import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DAY } from '../src/lib/time';
import { drainOutbox } from '../src/services/events';
import { importSchools } from '../src/services/schools';
import { schoolHousekeeping } from '../src/services/school-review';
import { seedUser } from './helpers';
import { d1 } from './pg';

// school.pii_cleared (docs/14 finding 4): after the 90-day clearing, UniBooks (which keeps copies) is told once per person, in batches,
// with no personal data; UniCou (no school mirror) and people UniBooks never saw hear nothing.
const AT = Date.UTC(2028, 5, 1);
const EDU = 'secret.person@pc-u.edu.tw';
const NUMBER = 'PC-SECRET-77';
let n = 0;

beforeAll(async () => {
  await importSchools(env, [{ name: 'PII U', email_domain: 'pc-u.edu.tw', region: 'TW', code: 'PCU', city: 'TPE' }], true);
});
afterEach(() => vi.restoreAllMocks());

interface Opts {
  products?: string[];
  expiredAgo?: number | null; // null: no expiry (live)
  email?: string;
  number?: string;
}
async function person(o: Opts = {}) {
  const i = ++n;
  const id = await seedUser({ email: `pc${i}@example.com` });
  for (const p of o.products ?? ['unibooks']) {
    await d1.prepare('INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, 1, 2)').bind(id, p).run();
  }
  await d1
    .prepare(
      `INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, student_number, verified_at, expires_at, is_active, created_at, updated_at)
     VALUES (?, ?, 'TW', 'TW-PCU', ?, 'email', ?, 1, ?, 1, 1, 1)`,
    )
    .bind(
      `pv-${id}`,
      id,
      o.email ?? `pc${i}@pc-u.edu.tw`,
      o.number ?? null,
      o.expiredAgo === null ? null : AT - (o.expiredAgo ?? 100 * DAY),
    )
    .run();
  return id;
}
const sendBatch = () => vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'sendBatch').mockResolvedValue(undefined as never);
type Sent = { body: Record<string, unknown> };
const bodies = (spy: ReturnType<typeof sendBatch>) => spy.mock.calls.flatMap((c) => c[0] as unknown as Sent[]).map((m) => m.body);

describe('school.pii_cleared', () => {
  it('sends exactly one event per cleared person, only to UniBooks, with no personal data, and none the second time', async () => {
    const both = await person({ email: EDU, number: NUMBER }); // a verification AND an approved request cleared: still one event
    await d1
      .prepare(
        "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, reviewed_at, created_at, updated_at) VALUES (?, ?, 'TW', 'TW-PCU', ?, 'approved', ?, 1, ?)",
      )
      .bind(`pq-${both}`, both, NUMBER, AT - 400 * DAY, AT - 400 * DAY)
      .run();
    const other = await person();
    const couOnly = await person({ products: ['unicou'] });
    const live = await person({ expiredAgo: null });
    const fresh = await person({ expiredAgo: 10 * DAY });
    const nobody = await person({ products: [] });
    const books = sendBatch();
    const cou = vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'sendBatch').mockResolvedValue(undefined as never);
    const single = vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send');

    const report = await schoolHousekeeping(env, AT);
    expect(report).toMatchObject({ clearedVerifications: 4, clearedStudentNumbers: 1, piiEvents: 2 });
    // The outbox rows written with the clearing are gone once the queue took the messages.
    const left = await d1.prepare("SELECT COUNT(*)::int AS n FROM event_outbox WHERE id LIKE 'pii-%'").first<{ n: number }>();
    expect(left?.n).toBe(0);
    const sent = bodies(books);
    expect(sent.map((m) => m.userId).sort()).toEqual([both, other].sort());
    for (const m of sent) {
      expect(Object.keys(m).sort()).toEqual(['at', 'clearedAt', 'eventId', 'type', 'userId', 'v']);
      expect(m).toMatchObject({ type: 'school.pii_cleared', clearedAt: AT });
    }
    const raw = JSON.stringify(books.mock.calls);
    expect(raw).not.toContain(EDU);
    expect(raw).not.toContain(NUMBER);
    expect(raw).not.toContain('@');
    expect(new Set(sent.map((m) => m.eventId)).size).toBe(2);
    expect(cou).not.toHaveBeenCalled();
    expect(single).not.toHaveBeenCalled();
    for (const u of [couOnly, live, fresh, nobody]) expect(sent.map((m) => m.userId)).not.toContain(u);

    // nothing left to clear: nothing is sent
    books.mockClear();
    expect(await schoolHousekeeping(env, AT)).toMatchObject({ clearedVerifications: 0, clearedStudentNumbers: 0, piiEvents: 0 });
    expect(books).not.toHaveBeenCalled();
  });

  it('batches: at most 100 messages per sendBatch call, every person once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 230; i++) ids.push(await person());
    const books = sendBatch();
    const report = await schoolHousekeeping(env, AT);
    expect(report.piiEvents).toBe(230);
    expect(books.mock.calls.map((c) => (c[0] as unknown[]).length)).toEqual([100, 100, 30]);
    expect(
      bodies(books)
        .map((m) => m.userId)
        .sort(),
    ).toEqual([...ids].sort());
  }, 60_000);

  it('keeps the event in the outbox when the queue refuses it, and the drain delivers it', async () => {
    const id = await person();
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'sendBatch').mockRejectedValue(new Error('queue down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const report = await schoolHousekeeping(env, AT);
    expect(report.piiEvents).toBe(0);
    const row = await d1
      .prepare("SELECT payload FROM event_outbox WHERE product = 'unibooks' AND payload LIKE ?")
      .bind(`%${id}%`)
      .first<{ payload: string }>();
    expect(JSON.parse(row?.payload ?? '{}')).toMatchObject({ type: 'school.pii_cleared', userId: id, clearedAt: AT });
    vi.restoreAllMocks();
    const delivered: unknown[] = [];
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockImplementation((m) => {
      delivered.push(m);
      return Promise.resolve(undefined as never);
    });
    await drainOutbox(env);
    expect(delivered).toContainEqual(expect.objectContaining({ type: 'school.pii_cleared', userId: id }));
  });
});
