import type { Env } from '../env';

/** Cloudflare Turnstile server-side check. A missing token or any failure of the check is a failed challenge. */
export async function verifyTurnstile(env: Env, token: string | undefined, ip: string | undefined): Promise<boolean> {
  if (!token) return false;
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) body.set('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return false;
    return (await res.json<{ success?: boolean }>()).success === true;
  } catch {
    return false;
  }
}
