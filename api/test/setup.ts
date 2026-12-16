/**
 * Every test file starts from the migrated seed (as with the D1 pool: one database per file, kept across that file's tests). Clients
 * opened outside a request (tests calling services directly) are closed after each test: each test is its own I/O context.
 */
import { afterEach } from 'vitest';
import { closeUnscoped } from '../src/db';
import { d1 } from './pg';

await d1.exec(`SELECT test_support.restore('test_seed')`);

afterEach(async () => {
  await closeUnscoped();
});
