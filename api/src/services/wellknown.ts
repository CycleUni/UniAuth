/**
 * WebAuthn Related Origin Requests: GET https://cycleuni.com/.well-known/webauthn lists the origins that may use passkeys
 * with RP ID cycleuni.com. Built from the `allowed_origins` of every active product, so a product's origin is published
 * by registering it (PATCH /admin/clients/:id), nothing else to keep in step.
 */
import { asc, eq } from 'drizzle-orm';
import { clients, createDb } from '../db';
import type { Env } from '../env';

/** Browsers read at most this many distinct registrable-domain labels (unibooks.app -> "unibooks"); extras are ignored by them. */
export const MAX_LABELS = 5;

const SECOND_LEVEL = new Set(['com', 'co', 'org', 'net', 'edu', 'gov', 'ac']);

/**
 * The registrable-domain label of a host without a public suffix list: the part before the TLD, one further left for the
 * usual two-level suffixes (com.tw, co.uk). Good enough to count against the cap; the browser has the real list.
 */
export function registrableLabel(host: string): string {
  const parts = host.split('.');
  if (parts.length < 2) return host;
  const tld = parts[parts.length - 1] ?? '';
  const second = parts[parts.length - 2] ?? '';
  return tld.length === 2 && SECOND_LEVEL.has(second) && parts.length >= 3 ? (parts[parts.length - 3] ?? second) : second;
}

export async function relatedOrigins(env: Env): Promise<string[]> {
  const results = await createDb(env.UNIAUTH_DB)
    .select({ id: clients.id, allowed_origins: clients.allowedOrigins })
    .from(clients)
    .where(eq(clients.isActive, 1))
    .orderBy(asc(clients.id));
  const labels = new Set<string>();
  const out = new Set<string>();
  for (const row of results) {
    for (const raw of JSON.parse(row.allowed_origins) as string[]) {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        continue;
      }
      // https only; an origin is scheme+host+port, so anything with a path, query or credentials is not one.
      if (url.protocol !== 'https:' || url.origin !== raw || url.origin === env.SITE_ORIGIN) continue;
      const label = registrableLabel(url.hostname);
      if (!labels.has(label) && labels.size >= MAX_LABELS) {
        console.warn('webauthn related origin omitted: more than five registrable domains', row.id, url.origin);
        continue;
      }
      labels.add(label);
      out.add(url.origin);
    }
  }
  return [...out];
}
