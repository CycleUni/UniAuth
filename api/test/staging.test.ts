import { expect, it } from 'vitest';
import { hashPassword } from '../scripts/staging-seed.mjs';
import { verifyPassword } from '../src/lib/crypto';

it('the staging seed writes passwords the Worker accepts', async () => {
  const stored = hashPassword('a staging password');
  expect(await verifyPassword('a staging password', stored)).toBe(true);
  expect(await verifyPassword('another one', stored)).toBe(false);
});
