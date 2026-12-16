import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { missingConsents } from '../src/services/consents';
import { seedUser } from './helpers';
import { d1 } from './pg';

const accept = (userId: string, document: string, version: string) =>
  d1
    .prepare('INSERT INTO user_consents (user_id, document, version, accepted_at) VALUES (?, ?, ?, 1)')
    .bind(userId, document, version)
    .run();
const setVersion = (document: string, value: string | null) =>
  value === null
    ? d1.prepare('DELETE FROM platform_settings WHERE key = ?').bind(`terms.${document}`).run()
    : d1
        .prepare(
          'INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, 0) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        )
        .bind(`terms.${document}`, value)
        .run();

describe('missingConsents (one statement)', () => {
  beforeEach(async () => {
    await setVersion('cycleuni', '2026-12-01');
    await setVersion('unibooks', '2026-12-01');
  });

  it('lists the account terms and the product document, in that order, until each is accepted at the current version', async () => {
    const id = await seedUser({ email: 'mc1@example.com' });
    expect(await missingConsents(env, id, 'unibooks')).toEqual(['cycleuni', 'unibooks']);
    await accept(id, 'unibooks', '2026-12-01');
    expect(await missingConsents(env, id, 'unibooks')).toEqual(['cycleuni']);
    await accept(id, 'cycleuni', '2026-12-01');
    expect(await missingConsents(env, id, 'unibooks')).toEqual([]);
  });

  it('counts only the current version, and another product document does not help', async () => {
    const id = await seedUser({ email: 'mc2@example.com' });
    await accept(id, 'cycleuni', '2026-12-01');
    await accept(id, 'unibooks', '2026-01-01');
    await accept(id, 'unicou', '2026-12-01');
    expect(await missingConsents(env, id, 'unibooks')).toEqual(['unibooks']);
    expect(await missingConsents(env, id, 'unicou')).toEqual([]);
    await setVersion('cycleuni', '2027-01-01');
    expect(await missingConsents(env, id, 'unicou')).toEqual(['cycleuni']);
  });

  it("treats a document with no setting row as version '0'", async () => {
    const id = await seedUser({ email: 'mc3@example.com' });
    await setVersion('unibooks', null);
    await accept(id, 'cycleuni', '2026-12-01');
    expect(await missingConsents(env, id, 'unibooks')).toEqual(['unibooks']);
    await accept(id, 'unibooks', '0');
    expect(await missingConsents(env, id, 'unibooks')).toEqual([]);
  });

  it('keeps a repeated document twice, as the loop did', async () => {
    const id = await seedUser({ email: 'mc4@example.com' });
    expect(await missingConsents(env, id, 'cycleuni')).toEqual(['cycleuni', 'cycleuni']);
  });
});
