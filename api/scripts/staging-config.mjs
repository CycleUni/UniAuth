// The staging Worker's configuration, derived from the production one (UniCou docs/staging.md). There is ONE staging environment, shared by
// every branch: one Worker, one database, one set of buckets, queues and Durable Objects. It is derived so that the two cannot drift
// apart, and it stops at anything it does not know: a new kind of resource must be given a staging counterpart here before staging can
// be deployed, never quietly point at production's. Pure, so the tests can run it inside workerd; staging.mjs reads and writes files.
// UniAuth has a copy of this file (api/scripts/staging-config.mjs): keep them the same.

/** Per-Worker settings: the same text means something of the staging Worker's own (a Durable Object namespace belongs to its Worker). */
const SAME = new Set([
  '$schema',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'minify',
  'upload_source_maps',
  'placement',
  'dev',
  'assets',
  'version_metadata',
  'migrations',
]);
/** Production only. Crons: the account has five in all, and staging's daily clean-up is `npm run staging:reset`. */
const DROPPED = new Set(['previews', 'triggers']);

/** `unicou-push` → `unicou-push-staging`, `unicou-push-dlq` → `unicou-push-staging-dlq` (the names src/queues/index.ts knows). */
const queueName = (name) => (name.endsWith('-dlq') ? `${name.slice(0, -4)}-staging-dlq` : `${name}-staging`);

/** Before the resource exists: enough for `wrangler deploy --dry-run`; a real deploy is refused (missingStagingIds). */
const NOT_CREATED = 'not-created-yet';

const only = (list, key) => {
  if (list.length !== 1) throw new Error(`staging: ${key} has ${list.length} entries, staging.json has an id for one`);
  return list[0];
};

const DERIVE = {
  name: (name) => `${name}-staging`,
  workers_dev: () => false,
  preview_urls: () => false,
  routes: (_, s) => [{ pattern: s.host, custom_domain: true }],
  vars: (vars, s) => {
    for (const k of Object.keys(s.vars))
      if (!(k in vars)) throw new Error(`staging: staging.json sets ${k}, which production does not have`);
    return { ...vars, ...s.vars };
  },
  hyperdrive: (list, s) => [{ ...only(list, 'hyperdrive'), id: s.hyperdrive_id || NOT_CREATED }],
  kv_namespaces: (list, s) => [{ ...only(list, 'kv_namespaces'), id: s.kv_id || NOT_CREATED }],
  r2_buckets: (list) => list.map((b) => ({ ...b, bucket_name: `${b.bucket_name}-staging` })),
  durable_objects: (o) => {
    if (o.bindings.some((b) => b.script_name))
      throw new Error("staging: a Durable Object of another Worker (script_name) would be production's");
    return o;
  },
  services: (list, s) => [{ ...only(list, 'services'), service: s.auth_service }],
  queues: (q) => ({
    producers: q.producers.map((p) => ({ ...p, queue: queueName(p.queue) })),
    consumers: q.consumers.map((c) => ({
      ...c,
      queue: queueName(c.queue),
      ...(c.dead_letter_queue ? { dead_letter_queue: queueName(c.dead_letter_queue) } : {}),
    })),
  }),
  // Counters are shared by everything in the account that names the same id.
  ratelimits: (list) => list.map((r) => ({ ...r, namespace_id: `9${r.namespace_id}` })),
  analytics_engine_datasets: (list) => list.map((d) => ({ ...d, dataset: `${d.dataset}_staging` })),
  observability: (o) => ({
    ...o,
    head_sampling_rate: 1,
    ...(o.logs ? { logs: { ...o.logs, head_sampling_rate: 1 } } : {}),
  }),
};

/** The staging wrangler configuration. @param production wrangler.jsonc, parsed. @param staging staging.json, parsed. */
export function stagingConfig(production, staging) {
  const out = staging.account_id ? { account_id: staging.account_id } : {};
  for (const [key, value] of Object.entries(production)) {
    if (DROPPED.has(key)) continue;
    if (SAME.has(key)) out[key] = value;
    else if (Object.hasOwn(DERIVE, key)) out[key] = DERIVE[key](value, staging);
    else throw new Error(`staging: do not know what "${key}" of wrangler.jsonc should be in staging; add it to scripts/staging-config.mjs`);
  }
  return out;
}

/** What staging.json still lacks before anything can be deployed; [] = nothing. */
export const missingStagingIds = (staging) => ['account_id', 'hyperdrive_id', 'kv_id', 'database_host'].filter((k) => !staging[k]);

/**
 * Throws unless `url` is the direct connection to the staging database. The host is the whole check: the staging branch has the same
 * database and role names as production.
 */
export function assertStagingDatabase(url, staging) {
  if (!staging.database_host)
    throw new Error('staging: database_host is empty in staging.json, so no database can be told to be the staging one');
  let host;
  try {
    host = new URL(url ?? '').hostname;
  } catch {
    throw new Error('staging: DATABASE_URL is missing or not a URL (.dev.vars.staging)');
  }
  if (host !== staging.database_host) throw new Error(`staging: DATABASE_URL is at ${host}, not at the staging database; nothing was done`);
}
