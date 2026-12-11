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

const MISSING_SQL = `SELECT d.ord AS ord,
            EXISTS (SELECT 1 FROM user_consents c WHERE c.user_id = ?1 AND c.document = d.document AND c.version = COALESCE(s.value, '0')) AS accepted
       FROM (SELECT 0 AS ord, ?2 AS document UNION ALL SELECT 1, ?3) d
       LEFT JOIN platform_settings s ON s.key = 'terms.' || d.document
      ORDER BY d.ord`;

/** The one statement behind `missingConsents`, for a `db.batch` that also does other work. Read its rows with `missingFromRows`. */
export function missingConsentsStatement(env: Env, userId: string, clientDocument: ConsentDocument): D1PreparedStatement {
  return env.UNIAUTH_DB.prepare(MISSING_SQL).bind(userId, 'cycleuni', clientDocument);
}

/** The documents `missingConsentsStatement` found not accepted at their current version, in required order (account terms first). */
export function missingFromRows(rows: { accepted: number }[], clientDocument: ConsentDocument): ConsentDocument[] {
  const required: ConsentDocument[] = ['cycleuni', clientDocument];
  return required.filter((_, i) => rows[i]?.accepted !== 1);
}

/**
 * Documents a user must accept (at their current version) before using `clientDocument`: the account terms plus the product's.
 * One statement: the current version of each (a document with no setting row counts as '0', as in `currentVersion`) and whether
 * the user holds exactly that version; `ord` keeps the order and any duplicate.
 */
export async function missingConsents(env: Env, userId: string, clientDocument: ConsentDocument): Promise<ConsentDocument[]> {
  const { results } = await missingConsentsStatement(env, userId, clientDocument).all<{ ord: number; accepted: number }>();
  return missingFromRows(results, clientDocument);
}

/** Accepting a version that is not the current one fails (the documents changed while they were open). */
export async function acceptConsent(env: Env, userId: string, document: ConsentDocument, version: string): Promise<void> {
  if (version !== (await currentVersion(env, document))) throw new AppError('common.errConflict', { version: 'outdated' });
  await env.UNIAUTH_DB.prepare('INSERT OR IGNORE INTO user_consents (user_id, document, version, accepted_at) VALUES (?, ?, ?, ?)')
    .bind(userId, document, version, now())
    .run();
}
