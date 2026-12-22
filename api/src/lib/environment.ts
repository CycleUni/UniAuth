import type { Env } from '../env';
import { HOUR, MINUTE } from './time';

/**
 * Whether the staff sign-in rules apply (docs/07 §7.1): a password alone never carries staff powers. Staff with no other method (passkey,
 * Google, Apple, school) are dormant, /admin needs such a method in the session, and the last one cannot be removed. They apply in production; local development and the test suite
 * (ENVIRONMENT 'development' / 'test') relax them. One place, so no check can drift to its own `=== 'production'`.
 */
export function staffSignInEnforced(env: Pick<Env, 'ENVIRONMENT'>): boolean {
  return env.ENVIRONMENT === 'production';
}

const positive = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** How long a staff member's session may be used on /admin/* (absolute and idle) and how fresh a sign-in a sensitive route wants, in ms. */
export function staffLimits(env: Pick<Env, 'STAFF_SESSION_HOURS' | 'STAFF_IDLE_MINUTES' | 'STAFF_STEPUP_MINUTES'>) {
  return {
    ttl: positive(env.STAFF_SESSION_HOURS, 8) * HOUR,
    idle: positive(env.STAFF_IDLE_MINUTES, 60) * MINUTE,
    stepUp: positive(env.STAFF_STEPUP_MINUTES, 15) * MINUTE,
  };
}
