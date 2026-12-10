import { describe, expect, it, vi } from 'vitest';
import { AppError, toResult } from '../src/lib/errors';
import { chunk } from '../src/lib/validate';

describe('toResult', () => {
  it('turns an AppError into a value and keeps fields and extra', async () => {
    const res = await toResult(() => Promise.reject(new AppError('auth.errConsentRequired', { a: 'b' }, { documents: ['cycleuni'] })));
    expect(res).toEqual({
      ok: false,
      code: 'auth.errConsentRequired',
      status: 403,
      fields: { a: 'b' },
      extra: { documents: ['cycleuni'] },
    });
  });

  it('answers a real bug with errInternal and no details (they go to the log)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await toResult(() => Promise.reject(new TypeError('SQLITE secret detail')))).toEqual({
      ok: false,
      code: 'common.errInternal',
      status: 500,
    });
    vi.restoreAllMocks();
  });
});

describe('chunk', () => {
  it('slices into pieces of at most 100 by default', () => {
    const parts = chunk(Array.from({ length: 250 }, (_, i) => i));
    expect(parts.map((p) => p.length)).toEqual([100, 100, 50]);
    expect(chunk([])).toEqual([]);
  });
});
