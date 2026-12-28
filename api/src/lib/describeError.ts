/**
 * An unexpected error as a log line may show it. A Postgres error quotes stored or submitted values (`detail`: the whole failing row,
 * password hash included; `message`: the value a column refused), so of those only the parts that name things are kept. Drizzle's own
 * message loses its bound values where it is raised (db/index.ts).
 */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return typeof e;
  const frames = (e.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  let head = `${e.name}: ${e.message}`;
  if (e.name === 'PostgresError') {
    const pg = e as unknown as Record<string, unknown>;
    const names = ['code', 'table_name', 'column_name', 'constraint_name', 'routine'];
    head = `PostgresError ${names.flatMap((n) => (typeof pg[n] === 'string' ? [`${n}=${pg[n]}`] : [])).join(' ')}`;
  }
  const cause = e.cause === undefined ? [] : [`cause: ${describeError(e.cause)}`];
  return [head, ...frames, ...cause].join('\n');
}
