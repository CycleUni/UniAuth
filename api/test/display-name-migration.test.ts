/**
 * 0005_display_name_from_parts.sql on real rows: the SQL must say the same as src/lib/names.ts, which writes the name from then on.
 * The migration already ran on the (empty) test database, so the file is run again here.
 */
import { expect, it } from 'vitest';
import { displayNameFrom } from '../src/lib/names';
import { d1 } from './pg';

// Typed in standing-version.test.ts.
const files = import.meta.glob('../src/db/migrations/0005_*.sql', { query: '?raw', import: 'default', eager: true });
const migration = Object.values(files)[0] ?? expect.fail('0005_*.sql is missing');

const parts: [given: string | null, family: string | null][] = [
  ['恭煥', '周'],
  ['Ada', 'Lovelace'],
  ['Ada', null],
  [null, '周'],
  ['Ada', '周'],
  ['々', 'A'],
  ['〇', 'A'],
  ['𠮷', 'A'], // outside the BMP
  ['A', '\u{31350}'],
  ['たろう', 'やまだ'], // kana and Hangul are not Han: given name first
  ['길동', '홍'],
  ['A', '、'], // CJK punctuation is not Han either
  ['\u3000恭煥\u00a0', '\t周 '],
  ['\ufeffAda\n', ' Lovelace\u2003'],
  ['A'.repeat(40), 'B'.repeat(40)],
  ['A'.repeat(49), 'B'], // cut right after the space
  ['名'.repeat(30), '𠮷'.repeat(25)],
  ['', ' \u3000'],
  [null, null],
];

it('writes the name src/lib/names.ts would, leaves accounts without parts and deleted ones alone, and changes nothing the second time', async () => {
  const insert = (id: string, given: string | null, family: string | null, display: string, deleted: number | null = null) =>
    d1
      .prepare(
        'INSERT INTO users (id, email, display_name, given_name, family_name, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?)',
      )
      .bind(id, `${id}@names.test`, display, given, family, deleted);
  await d1.batch([
    ...parts.map(([given, family], i) => insert(`dn-${i}`, given, family, 'Old Name')),
    insert('dn-right', '恭煥', '周', '周恭煥'),
    insert('dn-gone', '恭煥', '周', 'Deleted user', 5),
  ]);
  const read = async () =>
    new Map(
      (
        await d1
          .prepare("SELECT id, display_name, updated_at FROM users WHERE id LIKE 'dn-%'")
          .all<{ id: string; display_name: string; updated_at: number }>()
      ).results.map((r) => [r.id, r]),
    );

  const before = Date.now();
  await d1.exec(migration);
  const once = await read();
  for (const [i, [given, family]] of parts.entries()) {
    const row = once.get(`dn-${i}`);
    expect([given, family, row?.display_name]).toEqual([given, family, displayNameFrom(given, family) ?? 'Old Name']);
  }
  expect(once.get('dn-0')?.display_name).toBe('周恭煥');
  expect(once.get('dn-1')?.display_name).toBe('Ada Lovelace');
  // updated_at is the profileVersion the products compare: raised exactly where the name changed.
  expect(once.get('dn-0')?.updated_at).toBeGreaterThanOrEqual(before - 1000);
  expect(once.get(`dn-${parts.length - 1}`)).toMatchObject({ display_name: 'Old Name', updated_at: 1 });
  expect(once.get('dn-right')?.updated_at).toBe(1);
  expect(once.get('dn-gone')).toMatchObject({ display_name: 'Deleted user', updated_at: 1 });

  await d1.exec(migration);
  expect(await read()).toEqual(once);
});
