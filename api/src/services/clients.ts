import { eq } from 'drizzle-orm';
import { clients, createDb, firstRow, runBatch, type Statement } from '../db';
import type { Env } from '../env';
import { clientActive } from '../lib/client-config';
import { AppError } from '../lib/errors';
import type { ConsentDocument } from './consents';

/** One `clients` row, read once per request or RPC call and handed down to whatever needs a column of it. */
export interface ClientRow {
  id: string;
  consent_document: ConsentDocument;
}

/** The product, when it exists and is on (`CLIENTS_OFF`); else null. What it may do is in lib/client-config.ts, not in the row. */
export async function readClient(env: Env, id: string): Promise<ClientRow | null> {
  if (!clientActive(env, id)) return null;
  return (await clientStatement(env, id).then(firstRow)) ?? null;
}

const clientStatement = (env: Env, id: string) =>
  createDb(env.UNIAUTH_DB).select({ id: clients.id, consent_document: clients.consentDocument }).from(clients).where(eq(clients.id, id));

/**
 * A product call's first read with the product's own row in the same statement (`selects` must be builder selects): the guard costs no
 * statement of its own and is still read on every call. Refuses like the RPC `run()` when the product is off (before anything is sent)
 * or has no row.
 */
export async function readWithClient<const T extends readonly Statement[]>(
  env: Env,
  id: string,
  selects: T,
): Promise<{ client: ClientRow; rows: { -readonly [K in keyof T]: Awaited<T[K]> } }> {
  if (!clientActive(env, id)) throw new AppError('common.errForbidden');
  const [own, ...rows] = (await runBatch(createDb(env.UNIAUTH_DB), [clientStatement(env, id), ...selects] as Statement[])) as unknown[];
  const client = (own as ClientRow[])[0];
  if (!client) throw new AppError('common.errForbidden');
  return { client, rows: rows as { -readonly [K in keyof T]: Awaited<T[K]> } };
}
