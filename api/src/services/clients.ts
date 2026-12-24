import { eq } from 'drizzle-orm';
import { clients, createDb, firstRow } from '../db';
import type { Env } from '../env';
import { clientActive } from '../lib/client-config';
import type { ConsentDocument } from './consents';

/** One `clients` row, read once per request or RPC call and handed down to whatever needs a column of it. */
export interface ClientRow {
  id: string;
  consent_document: ConsentDocument;
}

/** The product, when it exists and is on (`CLIENTS_OFF`); else null. What it may do is in lib/client-config.ts, not in the row. */
export async function readClient(env: Env, id: string): Promise<ClientRow | null> {
  if (!clientActive(env, id)) return null;
  const row = await createDb(env.UNIAUTH_DB)
    .select({ id: clients.id, consent_document: clients.consentDocument })
    .from(clients)
    .where(eq(clients.id, id))
    .then(firstRow);
  return row ?? null;
}
