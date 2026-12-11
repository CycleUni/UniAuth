import { describe, expect, it } from 'vitest';
import { books, cou, seedUser } from './helpers';

describe('terms over RPC', () => {
  it('getTerms lists the account terms and the product own, with current versions', async () => {
    expect(await books().getTerms()).toEqual({
      ok: true,
      data: {
        documents: [
          { document: 'cycleuni', version: '2026-12-01' },
          { document: 'unibooks', version: '2026-12-01' },
        ],
      },
    });
    const r = await cou().getTerms();
    expect(r.ok && r.data.documents.map((d) => d.document)).toEqual(['cycleuni', 'unicou']);
  });

  it('acceptConsents records them and answers what is still missing', async () => {
    const id = await seedUser({ email: 'consent1@example.com' });
    const first = await books().acceptConsents({ userId: id, documents: [{ document: 'cycleuni', version: '2026-12-01' }] });
    expect(first).toMatchObject({ ok: true, data: { missing: ['unibooks'] } });
    const both = await books().acceptConsents({
      userId: id,
      documents: [
        { document: 'cycleuni', version: '2026-12-01' },
        { document: 'unibooks', version: '2026-12-01' },
      ],
    });
    expect(both).toMatchObject({ ok: true, data: { missing: [] } });
    expect(await books().checkSession({ userId: id })).toMatchObject({ ok: true, data: { consentsOutdated: false } });
  });

  it("refuses another product's document, an outdated version and an unknown user", async () => {
    const id = await seedUser({ email: 'consent2@example.com' });
    expect(await books().acceptConsents({ userId: id, documents: [{ document: 'unicou', version: '2026-12-01' }] })).toMatchObject({
      ok: false,
      code: 'common.errForbidden',
    });
    expect(await books().acceptConsents({ userId: id, documents: [{ document: 'unibooks', version: '1999-01-01' }] })).toMatchObject({
      ok: false,
      code: 'common.errConflict',
    });
    expect(await books().acceptConsents({ userId: 'nobody', documents: [{ document: 'unibooks', version: '2026-12-01' }] })).toMatchObject({
      ok: false,
      code: 'common.errNotFound',
    });
  });
});
