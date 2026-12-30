/**
 * The shared school registry (docs/00-concept.md §5.3): one `schools` table for every product, id `<REGION>-<CODE>` (TW-NTU),
 * email domains in `school_domains` (one domain, one school), and a counter in platform_settings that moves on every change so
 * products can cache and ask "what changed since N".
 */
import { and, asc, desc, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import { cities, createDb, firstRow, outer, platformSettings, regions, runBatch, schoolDomains, schools, type Statement } from '../db';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { edgePurge, PURGE_SSO, schoolPaths } from '../lib/edgeCache';
import { eventIntent, publishEvent } from './events';

export interface SchoolRecord {
  id: string;
  regionCode: string;
  code: string;
  name: string;
  translations: Record<string, Record<string, string>>;
  emailDomain: string;
  emailDomains: string[];
  studentEmailDomain: string;
  googleDomains: string[];
  cityCode: string | null;
  isActive: boolean;
  version: number;
}

interface SchoolRow {
  id: string;
  region_code: string;
  code: string;
  name: string;
  translations: string;
  email_domain: string;
  email_domains: string;
  student_email_domain: string;
  google_domains: string;
  city_code: string | null;
  is_active: number;
  version: number;
}

const COLUMNS = {
  id: schools.id,
  region_code: schools.regionCode,
  code: schools.code,
  name: schools.name,
  translations: schools.translations,
  email_domain: schools.emailDomain,
  email_domains: schools.emailDomains,
  student_email_domain: schools.studentEmailDomain,
  google_domains: schools.googleDomains,
  city_code: schools.cityCode,
  is_active: schools.isActive,
  version: schools.version,
};

export const toRecord = (r: SchoolRow): SchoolRecord => ({
  id: r.id,
  regionCode: r.region_code,
  code: r.code,
  name: r.name,
  translations: JSON.parse(r.translations) as SchoolRecord['translations'],
  emailDomain: r.email_domain,
  emailDomains: JSON.parse(r.email_domains) as string[],
  studentEmailDomain: r.student_email_domain,
  googleDomains: JSON.parse(r.google_domains) as string[],
  cityCode: r.city_code,
  isActive: r.is_active === 1,
  version: r.version,
});

/**
 * For the staff's list: a school that is in use (sign-in on, or with an administrator) and has no owner whose account works, and one
 * whose sign-in change waits for approval. Columns of the list's own statement.
 */
const MARKS = {
  no_owner: sql<number>`((EXISTS (SELECT 1 FROM school_sso m WHERE m.school_id = ${outer(schools.id)} AND m.enabled = 1)
      OR EXISTS (SELECT 1 FROM staff_roles a WHERE a.scope_type = 'school' AND a.scope_value = ${outer(schools.id)}
        AND a.role IN ('school_owner', 'school_it', 'school_academic')))
    AND NOT EXISTS (SELECT 1 FROM staff_roles o JOIN users ou ON ou.id = o.user_id WHERE o.role = 'school_owner'
      AND o.scope_type = 'school' AND o.scope_value = ${outer(schools.id)} AND ou.is_active = 1 AND ou.deleted_at IS NULL))::int`,
  draft_waiting: sql<number>`(EXISTS (SELECT 1 FROM school_sso_drafts d WHERE d.school_id = ${outer(schools.id)}))::int`,
};

const versionStatement = (env: Env) =>
  createDb(env.UNIAUTH_DB)
    .select({ value: platformSettings.value })
    .from(platformSettings)
    .where(eq(platformSettings.key, 'schools.version'));

/** `since`: only schools changed after that version (a product refreshing its cache). Inactive ones are included so it can drop them. */
export async function listSchools(
  env: Env,
  opts: { regionCode?: string | undefined; since?: number | undefined; ids?: string[] | undefined; marks?: boolean },
) {
  const db = createDb(env.UNIAUTH_DB);
  // One statement: the version belongs to exactly these rows.
  const [results, [version]] = await runBatch(db, [
    db
      .select(opts.marks ? { ...COLUMNS, ...MARKS } : COLUMNS)
      .from(schools)
      .where(
        and(
          opts.regionCode ? eq(schools.regionCode, opts.regionCode) : undefined,
          opts.since !== undefined ? gt(schools.version, opts.since) : eq(schools.isActive, 1),
          opts.ids ? inArray(schools.id, opts.ids) : undefined,
        ),
      )
      .orderBy(schools.regionCode, schools.code),
    versionStatement(env),
  ]);
  return {
    version: Number(version?.value ?? '0'),
    schools: results.map((r) => {
      const m = r as typeof r & { no_owner?: number; draft_waiting?: number };
      return m.no_owner === undefined ? toRecord(r) : { ...toRecord(r), noOwner: m.no_owner === 1, draftWaiting: m.draft_waiting === 1 };
    }),
  };
}

/** What anyone may see of a school: names only (no mailbox domains, no sign-in provider). Translations are cut down to `name`. */
export interface PublicSchool {
  id: string;
  regionCode: string;
  code: string;
  name: string;
  translations: Record<string, { name: string }>;
}
export const toPublicSchool = (s: SchoolRecord): PublicSchool => ({
  id: s.id,
  regionCode: s.regionCode,
  code: s.code,
  name: s.name,
  translations: Object.fromEntries(
    Object.entries(s.translations).flatMap(([lang, t]) => (typeof t.name === 'string' ? [[lang, { name: t.name }]] : [])),
  ),
});

/** Active schools, names only, for pages that show a school the person picked or verified (GET /schools). */
export async function listPublicSchools(env: Env, regionCode?: string) {
  const { version, schools } = await listSchools(env, { regionCode, since: undefined });
  return { version, schools: schools.map(toPublicSchool) };
}

/** Schools matching `where`, for a batch; `schoolIn` makes the record of its first row. */
export const schoolsStatement = (env: Env, where: SQL) => createDb(env.UNIAUTH_DB).select(COLUMNS).from(schools).where(where);
export const schoolIn = ([row]: SchoolRow[]): SchoolRecord | null => (row ? toRecord(row) : null);

export async function getSchool(env: Env, id: string): Promise<SchoolRecord | null> {
  return schoolIn(await schoolsStatement(env, eq(schools.id, id)));
}

/** The school whose mailbox domain this address is on, or null. `foo@cs.ntu.edu.tw` matches `ntu.edu.tw`: parent domains are tried. */
export async function matchSchoolByEmail(env: Env, email: string): Promise<SchoolRecord | null> {
  return schoolIn(await schoolByEmailStatement(env, email));
}

/** `matchSchoolByEmail` for a batch: the nearest domain wins (each candidate is the end of the one before it, so the longest). */
export function schoolByEmailStatement(env: Env, email: string) {
  const labels = (normalizeEmail(email).split('@')[1] ?? '').split('.');
  const candidates = labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'));
  return createDb(env.UNIAUTH_DB)
    .select(COLUMNS)
    .from(schoolDomains)
    .innerJoin(schools, eq(schools.id, schoolDomains.schoolId))
    .where(and(inArray(schoolDomains.domain, candidates), eq(schools.isActive, 1)))
    .orderBy(desc(sql`length(${schoolDomains.domain})`))
    .limit(1);
}

const toPlace = (r: { code: string; name: string; translations: string }) => ({
  code: r.code,
  name: r.name,
  translations: JSON.parse(r.translations) as Record<string, Record<string, string>>,
});

const regionsStatement = (env: Env) =>
  createDb(env.UNIAUTH_DB)
    .select({ code: regions.code, name: regions.name, translations: regions.translations })
    .from(regions)
    .where(eq(regions.isActive, 1))
    .orderBy(asc(regions.sortOrder), asc(regions.code));

const listRegions = async (env: Env) => (await regionsStatement(env)).map(toPlace);

/** The cities of every region. */
const citiesStatement = (env: Env) =>
  createDb(env.UNIAUTH_DB)
    .select({ region_code: cities.regionCode, code: cities.code, name: cities.name, translations: cities.translations })
    .from(cities)
    .orderBy(asc(cities.sortOrder), asc(cities.code));

/**
 * The languages a region's school names are translated into. `name` itself is the English one, so English is not listed. In code and not in
 * the table: regions only ever come with a migration.
 */
const REGION_LANGUAGES: Readonly<Record<string, readonly string[]>> = { TW: ['zh-TW'], HK: ['zh-HK'] };

/** The regions with their cities and languages, for the staff console's school pages. */
export async function listAdminRegions(env: Env) {
  const [regionRows, cityRows] = await runBatch(createDb(env.UNIAUTH_DB), [regionsStatement(env), citiesStatement(env)]);
  return regionRows.map((r) => ({
    ...toPlace(r),
    languages: REGION_LANGUAGES[r.code] ?? [],
    cities: cityRows.filter((city) => city.region_code === r.code).map(toPlace),
  }));
}

// ── a published school list ──

const LIST_HOST = 'raw.githubusercontent.com';
const LIST_OWNER = '/CycleUni/';
const LIST_MAX_BYTES = 2_000_000;
const LIST_TIMEOUT_MS = 10_000;

/**
 * The items of a school list published by CycleUni on GitHub. Fetched here because the console's pages may only talk to their own origin.
 * Only our own organisation's files: this must not become a way to make the Worker request any address (so no redirect is followed either).
 */
export async function fetchSchoolList(address: string): Promise<unknown[]> {
  const url = URL.parse(address);
  if (url?.protocol !== 'https:' || url.host !== LIST_HOST || url.username || url.password || !url.pathname.startsWith(LIST_OWNER))
    throw new AppError('common.errValidation', { url: 'invalid' });
  let data: unknown;
  try {
    const res = await fetch(url.href, { redirect: 'manual', signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (res.status !== 200 || Number(res.headers.get('Content-Length') ?? 0) > LIST_MAX_BYTES) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > LIST_MAX_BYTES) throw new Error('too large');
    data = JSON.parse(text);
  } catch (e) {
    console.warn('school list not fetched', url.href, e instanceof Error ? e.message : e);
    throw new AppError('common.errUnavailable');
  }
  const items = Array.isArray(data) ? (data as unknown[]) : (data as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new AppError('common.errUnavailable');
  return items as unknown[];
}

// ── bulk import (same item shape as CycleUniProject/SchoolList: matching key = email_domain, a missing key keeps what is stored) ──

const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/);

export const importItem = z.object({
  name: z.string().trim().min(1).max(200),
  email_domain: domain,
  region: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2,3}$/),
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9_-]{0,23}$/)
    .optional(),
  city: z.string().trim().max(8).nullable().optional(),
  translations: z.record(z.string(), z.record(z.string(), z.string().max(200))).optional(),
  email_domains: z.array(domain).max(20).optional(),
  student_email_domain: domain.or(z.literal('')).optional(),
  google_domains: z.array(domain).max(20).optional(),
  is_active: z.boolean().optional(),
});

export interface ImportReport {
  applied: boolean;
  created: string[];
  modified: { id: string; changes: string[] }[];
  unchanged: string[];
  errors: { index: number; email_domain: string; error: string }[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Plan (and, when `apply`, write) a batch of schools. Nothing is written unless every item is valid: a bad item (unknown region or
 * city, a short code or mailbox domain another school already has) fails the whole batch, as in the old bulk endpoint.
 */
export async function importSchools(env: Env, rawItems: unknown[], apply: boolean): Promise<ImportReport> {
  const report: ImportReport = { applied: false, created: [], modified: [], unchanged: [], errors: [] };
  const db = createDb(env.UNIAUTH_DB);
  const knownRegions = new Set((await db.select({ code: regions.code }).from(regions)).map((r) => r.code));
  const knownCities = new Set(
    (await db.select({ k: sql<string>`${cities.regionCode} || '/' || ${cities.code}` }).from(cities)).map((r) => r.k),
  );
  const existing = (await db.select(COLUMNS).from(schools)).map(toRecord);
  const byDomain = new Map(existing.map((s) => [s.emailDomain, s]));
  const domainOwner = new Map<string, string>();
  for (const r of await db.select({ domain: schoolDomains.domain, school_id: schoolDomains.schoolId }).from(schoolDomains)) {
    domainOwner.set(r.domain, r.school_id);
  }
  const takenCodes = new Set(existing.map((s) => s.id));

  type Plan = { next: SchoolRecord; isNew: boolean; changes: string[] };
  const plans: Plan[] = [];
  const fail = (index: number, email_domain: string, error: string) => report.errors.push({ index, email_domain, error });

  items: for (const [index, raw] of rawItems.entries()) {
    const parsed = importItem.safeParse(raw);
    const label =
      typeof (raw as { email_domain?: unknown } | null)?.email_domain === 'string' ? (raw as { email_domain: string }).email_domain : '?';
    if (!parsed.success) {
      fail(index, label, `invalid: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
      continue items;
    }
    const item = parsed.data;
    if (!knownRegions.has(item.region)) {
      fail(index, item.email_domain, 'unknown region');
      continue items;
    }
    if (item.city && !knownCities.has(`${item.region}/${item.city}`)) {
      fail(index, item.email_domain, 'unknown city');
      continue items;
    }

    const current = byDomain.get(item.email_domain);
    if (current && current.regionCode !== item.region) {
      fail(index, item.email_domain, 'region cannot change');
      continue items;
    }
    // New schools default their short code to the first label of the domain, with -2, -3… on a clash within the region.
    let code =
      item.code ??
      current?.code ??
      item.email_domain
        .split('.')[0]
        ?.toUpperCase()
        .replace(/[^A-Z0-9]/g, '') ??
      'SCHOOL';
    if (!current && !item.code) for (let n = 2; takenCodes.has(`${item.region}-${code}`); n++) code = `${code.replace(/-\d+$/, '')}-${n}`;
    const id = current?.id ?? `${item.region}-${code}`;
    if (current && code !== current.code) {
      fail(index, item.email_domain, 'short code cannot change');
      continue items;
    }
    if (!current && takenCodes.has(id)) {
      fail(index, item.email_domain, 'short code already used in this region');
      continue items;
    }

    const next: SchoolRecord = {
      id,
      regionCode: item.region,
      code,
      name: item.name,
      translations: item.translations ?? current?.translations ?? {},
      emailDomain: item.email_domain,
      emailDomains: item.email_domains ?? current?.emailDomains ?? [],
      studentEmailDomain: item.student_email_domain ?? current?.studentEmailDomain ?? '',
      googleDomains: item.google_domains ?? current?.googleDomains ?? [],
      cityCode: item.city === undefined ? (current?.cityCode ?? null) : item.city,
      isActive: item.is_active ?? current?.isActive ?? true,
      version: current?.version ?? 0,
    };
    for (const d of new Set([next.emailDomain, ...next.emailDomains, ...(next.studentEmailDomain ? [next.studentEmailDomain] : [])])) {
      const owner = domainOwner.get(d);
      if (owner !== undefined && owner !== id) {
        fail(index, item.email_domain, `domain ${d} belongs to ${owner}`);
        continue items;
      }
      domainOwner.set(d, id);
    }
    takenCodes.add(id);
    const fields = ['name', 'translations', 'emailDomains', 'studentEmailDomain', 'googleDomains', 'cityCode', 'isActive'] as const;
    const changes = current ? fields.filter((f) => !same(current[f], next[f])) : [];
    plans.push({ next, isNew: !current, changes: [...changes] });
  }

  for (const p of plans) {
    if (p.isNew) report.created.push(p.next.id);
    else if (p.changes.length) report.modified.push({ id: p.next.id, changes: p.changes });
    else report.unchanged.push(p.next.id);
  }
  if (!apply || report.errors.length > 0 || plans.every((p) => !p.isNew && p.changes.length === 0)) return report;

  const changed = plans.filter((p) => p.isNew || p.changes.length > 0);
  const bumped = await db
    .update(platformSettings)
    .set({ value: sql`(CAST(${platformSettings.value} AS integer) + 1)::text`, updatedAt: now() })
    .where(eq(platformSettings.key, 'schools.version'))
    .returning({ value: platformSettings.value })
    .then(firstRow);
  const version = Number(bumped?.value ?? '1');
  const at = now();
  const excluded = (column: string) => sql.raw(`excluded.${column}`);
  const statements: Statement[] = changed.flatMap(({ next: s }) => [
    db
      .insert(schools)
      .values({
        id: s.id,
        regionCode: s.regionCode,
        code: s.code,
        name: s.name,
        translations: JSON.stringify(s.translations),
        emailDomain: s.emailDomain,
        emailDomains: JSON.stringify(s.emailDomains),
        studentEmailDomain: s.studentEmailDomain,
        googleDomains: JSON.stringify(s.googleDomains),
        cityCode: s.cityCode,
        isActive: s.isActive ? 1 : 0,
        version,
        createdAt: at,
        updatedAt: at,
      })
      .onConflictDoUpdate({
        target: schools.id,
        set: {
          name: excluded('name'),
          translations: excluded('translations'),
          emailDomains: excluded('email_domains'),
          studentEmailDomain: excluded('student_email_domain'),
          googleDomains: excluded('google_domains'),
          cityCode: excluded('city_code'),
          isActive: excluded('is_active'),
          version: excluded('version'),
          updatedAt: excluded('updated_at'),
        },
      }),
    db.delete(schoolDomains).where(eq(schoolDomains.schoolId, s.id)),
    ...[...new Set([s.emailDomain, ...s.emailDomains, ...(s.studentEmailDomain ? [s.studentEmailDomain] : [])])].map((domain) =>
      db.insert(schoolDomains).values({ domain, schoolId: s.id }),
    ),
  ]);
  // One transaction: the whole import is written or none of it, together with the outbox row of `school.changed`. The version was
  // raised before (a failed import leaves a gap in the numbers, which "changed since N" does not mind, and no event).
  const draft = { type: 'school.changed', version } as const;
  const intent = eventIntent(env, draft);
  await runBatch(db, [...statements, ...intent.statements]);
  report.applied = true;
  await publishEvent(env, draft, { intent });
  const regionCodes = (await listRegions(env).catch(() => [])).map((r) => r.code);
  await edgePurge(env, [...schoolPaths(regionCodes), ...PURGE_SSO]);
  return report;
}

// ── one school (create or edit): the same planner and writer as the bulk import, so the version, the `school.changed` event and the
// school_domains rows behave identically and the products' mirrors stay correct. A school is never deleted: it is closed (is_active false).

/** Edit one school by id. Region, short code and main domain are fixed (they make the id); every other key left out keeps what is stored. */
export const schoolEdit = importItem.omit({ email_domain: true, region: true, code: true }).partial().strict();
export type SchoolEdit = z.infer<typeof schoolEdit>;

export interface SchoolSaveResult {
  report: ImportReport;
  school: SchoolRecord | null;
  changes: string[];
}

/** `id` absent: create (the main domain must not belong to a school yet, or it would silently edit that one). */
export async function saveSchool(env: Env, input: { id: string; edit: SchoolEdit } | { create: unknown }): Promise<SchoolSaveResult> {
  let item: unknown;
  if ('create' in input) {
    item = input.create;
    const d = (item as { email_domain?: unknown } | null)?.email_domain;
    if (typeof d === 'string') {
      const hit = await createDb(env.UNIAUTH_DB)
        .select({ id: schools.id })
        .from(schools)
        .where(eq(schools.emailDomain, d.trim().toLowerCase()))
        .then(firstRow);
      if (hit) {
        const report: ImportReport = { applied: false, created: [], modified: [], unchanged: [], errors: [] };
        report.errors.push({ index: 0, email_domain: d, error: 'a school with this main domain already exists' });
        return { report, school: null, changes: [] };
      }
    }
  } else {
    const current = await getSchool(env, input.id);
    if (!current) throw new AppError('common.errNotFound');
    item = {
      ...input.edit,
      name: input.edit.name ?? current.name,
      email_domain: current.emailDomain,
      region: current.regionCode,
      code: current.code,
    };
  }
  const report = await importSchools(env, [item], true);
  const id = report.created[0] ?? report.modified[0]?.id ?? report.unchanged[0] ?? ('id' in input ? input.id : undefined);
  const school = report.errors.length > 0 || !id ? null : await getSchool(env, id);
  return { report, school, changes: report.modified[0]?.changes ?? [] };
}
