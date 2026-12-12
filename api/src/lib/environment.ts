import type { Env } from '../env';

/**
 * Whether the staff passkey rules apply (docs/08 A1, D.2): staff without a passkey are dormant, /admin needs a passkey in the session,
 * the last passkey of a staff member cannot be removed. They apply in production AND staging, so staging can verify them; only
 * local development and the test suite (ENVIRONMENT 'development' / 'test') relax them. One place, so no check can drift to
 * `=== 'production'` and silently switch staging off.
 */
export function staffPasskeyEnforced(env: Pick<Env, 'ENVIRONMENT'>): boolean {
  return env.ENVIRONMENT === 'production' || env.ENVIRONMENT === 'staging';
}
