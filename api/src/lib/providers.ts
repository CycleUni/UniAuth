/** What the sign-in routes (routes/auth.ts) and the account routes (routes/me.ts) share about Google and Apple ID tokens. */
import * as z from 'zod';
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

/** Proof of who is asking, for re-authentication (/me/reauth) and for rebinding a provider (RPC `rebind`): the password or a fresh ID token. */
export const proofBody = z.discriminatedUnion('type', [
  z.object({ type: z.literal('password'), password: z.string().min(1).max(256) }),
  z.object({ type: z.literal('google'), credential: z.string().min(1).max(8192), nonce: z.string().max(256).optional() }),
  z.object({ type: z.literal('apple'), credential: z.string().min(1).max(8192), nonce: z.string().max(256).optional() }),
]);
