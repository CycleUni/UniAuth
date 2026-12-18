/** What the sign-in routes (routes/auth.ts) and the account routes (routes/me.ts) share about Google and Apple ID tokens. */
import { z } from 'zod';
import type { Env } from '../env';
import type { Provider } from '../services/idsignin';

/** A comma-separated var (GOOGLE_CLIENT_IDS) as a list: trimmed, no empty entries. */
export const ids = (raw: string): string[] =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** The audiences an ID token may be issued for, per provider: Google's client IDs; Apple's app IDs and the web Services ID. */
export const audiencesOf = (
  env: Pick<Env, 'GOOGLE_CLIENT_IDS' | 'APPLE_CLIENT_IDS' | 'APPLE_SERVICES_ID'>,
): Record<Provider, string[]> => ({
  google: ids(env.GOOGLE_CLIENT_IDS),
  apple: [...ids(env.APPLE_CLIENT_IDS), ...ids(env.APPLE_SERVICES_ID)],
});

/**
 * The Google client ids whose tokens may omit the nonce: the old native app flow (docs/16-hardening.md §4). Default none, so every
 * web flow (the hosted page, linking, rebind, a product's RPC) needs a nonce. Sunset: empty GOOGLE_NATIVE_CLIENT_IDS, or set
 * GOOGLE_NATIVE_NONCE_UNTIL (an ISO date) and the exemption ends by itself on that day.
 */
export function nonceExemptOf(env: Pick<Env, 'GOOGLE_NATIVE_CLIENT_IDS' | 'GOOGLE_NATIVE_NONCE_UNTIL'>, at: number = Date.now()): string[] {
  const list = ids(env.GOOGLE_NATIVE_CLIENT_IDS ?? '');
  const until = env.GOOGLE_NATIVE_NONCE_UNTIL ? Date.parse(env.GOOGLE_NATIVE_NONCE_UNTIL) : Infinity;
  // An unreadable date ends the exemption: failing closed is the safe way to be wrong about a sunset.
  return at < until ? list : [];
}

/** Proof of who is asking, for re-authentication (/me/reauth) and for rebinding a provider (/auth/rebind): the password or a fresh ID token. */
export const proofBody = z.discriminatedUnion('type', [
  z.object({ type: z.literal('password'), password: z.string().min(1).max(256) }),
  z.object({ type: z.literal('google'), credential: z.string().min(1).max(8192), nonce: z.string().max(256).optional() }),
  z.object({ type: z.literal('apple'), credential: z.string().min(1).max(8192), nonce: z.string().max(256).optional() }),
]);
