import { eq, like, sql, type SQL } from 'drizzle-orm';
import { createDb, firstRow, platformSettings, userConsents } from '../db';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { now } from '../lib/time';

export const DOCUMENTS = ['cycleuni', 'unibooks', 'unicou'] as const;
export type ConsentDocument = (typeof DOCUMENTS)[number];

/** Every document's current terms version, keyed by document (GET /config). */
export async function termsVersions(env: Env): Promise<Record<string, string>> {
  const rows = await termsStatement(env);
  return Object.fromEntries(rows.map((r) => [r.key.slice(6), r.value]));
}

export async function currentVersion(env: Env, document: ConsentDocument): Promise<string> {
  const row = await createDb(env.UNIAUTH_DB)
    .select({ value: platformSettings.value })
    .from(platformSettings)
    .where(eq(platformSettings.key, `terms.${document}`))
    .then(firstRow);
  return row?.value ?? '0';
}

/**
 * The one statement behind `missingConsents`, for a `db.batch` that also does other work. Read its rows with `missingFromRows`.
 * The two documents come in as a two-row derived table (`d`). Both arguments may be SQL, for a read that finds them itself.
 */
export function missingConsentsStatement(env: Env, userId: string | SQL, clientDocument: ConsentDocument | SQL) {
  const c = userConsents;
  const s = platformSettings;
  return createDb(env.UNIAUTH_DB)
    .select({
      ord: sql<number>`d.ord`,
      accepted: sql<number>`(EXISTS (SELECT 1 FROM ${c} WHERE ${c.userId} = ${userId} AND ${c.document} = d.document AND ${c.version} = COALESCE(${s.value}, '0')))::int`,
    })
    .from(sql`(SELECT 0 AS ord, ${'cycleuni'} AS document UNION ALL SELECT 1, ${clientDocument}) d`)
    .leftJoin(s, sql`${s.key} = 'terms.' || d.document`)
    .orderBy(sql`d.ord`);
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
  return missingFromRows(await missingConsentsStatement(env, userId, clientDocument), clientDocument);
}

/** `terms.<document>` settings rows, for the current version of several documents at once: read them with `versionIn`. */
export const termsStatement = (env: Env) =>
  createDb(env.UNIAUTH_DB)
    .select({ key: platformSettings.key, value: platformSettings.value })
    .from(platformSettings)
    .where(like(platformSettings.key, 'terms.%'));
export const versionIn = (rows: { key: string; value: string }[], document: ConsentDocument): string =>
  rows.find((r) => r.key === `terms.${document}`)?.value ?? '0';

/**
 * Accept several documents at the versions the person saw (`rows`: `termsStatement`). The first outdated one is a conflict, as in
 * `acceptConsent`, and the ones before it are accepted.
 */
export async function acceptConsents(
  env: Env,
  userId: string,
  documents: { document: ConsentDocument; version: string }[],
  rows: { key: string; value: string }[],
): Promise<void> {
  const outdated = documents.findIndex((d) => d.version !== versionIn(rows, d.document));
  const good = outdated < 0 ? documents : documents.slice(0, outdated);
  if (good.length > 0) {
    await createDb(env.UNIAUTH_DB)
      .insert(userConsents)
      .values(good.map((d) => ({ userId, document: d.document, version: d.version, acceptedAt: now() })))
      .onConflictDoNothing();
  }
  if (outdated >= 0) throw new AppError('common.errConflict', { version: 'outdated' });
}

/** Accepting a version that is not the current one fails (the documents changed while they were open). */
export async function acceptConsent(env: Env, userId: string, document: ConsentDocument, version: string): Promise<void> {
  if (version !== (await currentVersion(env, document))) throw new AppError('common.errConflict', { version: 'outdated' });
  await createDb(env.UNIAUTH_DB).insert(userConsents).values({ userId, document, version, acceptedAt: now() }).onConflictDoNothing();
}
