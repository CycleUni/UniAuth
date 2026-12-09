/** PKCE S256: base64url(SHA-256(verifier)) must equal the challenge sent at /authorize. */
export async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** RFC 7636: verifier is 43–128 chars of [A-Za-z0-9-._~]; a challenge (S256) is 43 base64url chars. */
export const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
export const CHALLENGE_RE = /^[A-Za-z0-9\-_]{43}$/;
