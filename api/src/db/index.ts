/**
 * Drizzle client over D1 (same shape as UniCou's and UniBooks' src/db/index.ts). Build one per use with `createDb(env.UNIAUTH_DB)`;
 * it is a thin wrapper over the binding, so there is nothing to cache or pass through the request context.
 */
import { drizzle } from 'drizzle-orm/d1';
import * as schema from './schema';

export function createDb(d1: D1Database) {
  return drizzle(d1, { schema });
}

export type Database = ReturnType<typeof createDb>;

export * from './schema';
export { schema };
