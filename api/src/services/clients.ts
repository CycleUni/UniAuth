import { eq } from 'drizzle-orm';
import { clients, createDb, firstRow } from '../db';
import type { Env } from '../env';
import type { ConsentDocument } from './consents';

/** One `clients` row, read once per request or RPC call and handed down to whatever needs a column of it. */
export interface ClientRow {
  id: string;
  redirect_uris: string;
  allowed_origins: string;
  google_audiences: string;
  apple_audiences: string;
  consent_document: ConsentDocument;
  is_active: number;
}

/** The whole row (active or not); null when there is no such client. Never cached across calls: a deactivation applies at once. */
export async function readClient(env: Env, id: string): Promise<ClientRow | null> {
  const row = await createDb(env.UNIAUTH_DB)
    .select({
      id: clients.id,
      redirect_uris: clients.redirectUris,
      allowed_origins: clients.allowedOrigins,
      google_audiences: clients.googleAudiences,
      apple_audiences: clients.appleAudiences,
      consent_document: clients.consentDocument,
      is_active: clients.isActive,
    })
    .from(clients)
    .where(eq(clients.id, id))
    .then(firstRow);
  return row ?? null;
}
