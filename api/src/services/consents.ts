import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { now } from '../lib/time';

export const DOCUMENTS = ['cycleuni', 'unibooks', 'unicou'] as const;
export type ConsentDocument = (typeof DOCUMENTS)[number];

export async function currentVersion(env: Env, document: ConsentDocument): Promise<string> {
  const row = await env.UNIAUTH_DB.prepare('SELECT value FROM platform_settings WHERE key = ?')
    .bind(`terms.${document}`)
    .first<{ value: string }>();
  return row?.value ?? '0';
}

/** Documents a user must accept (at their current version) before using `clientDocument`: the account terms plus the product's. */
export async function missingConsents(env: Env, userId: string, clientDocument: ConsentDocument): Promise<ConsentDocument[]> {
  const required: ConsentDocument[] = ['cycleuni', clientDocument];
  const missing: ConsentDocument[] = [];
  for (const document of required) {
    const version = await currentVersion(env, document);
    const row = await env.UNIAUTH_DB.prepare('SELECT 1 AS ok FROM user_consents WHERE user_id = ? AND document = ? AND version = ?')
      .bind(userId, document, version)
      .first();
    if (!row) missing.push(document);
  }
  return missing;
}

/** Accepting a version that is not the current one fails (the documents changed while they were open). */
export async function acceptConsent(env: Env, userId: string, document: ConsentDocument, version: string): Promise<void> {
  if (version !== (await currentVersion(env, document))) throw new AppError('common.errConflict', { version: 'outdated' });
  await env.UNIAUTH_DB.prepare('INSERT OR IGNORE INTO user_consents (user_id, document, version, accepted_at) VALUES (?, ?, ?, ?)')
    .bind(userId, document, version, now())
    .run();
}
