/**
 * Asking a school whether a password is right (docs/18-school-password.md): the three ways, and the counters that protect the
 * school's accounts. The password exists only in the arguments of one call: nothing here logs, stores or throws it, a school's
 * answer is never put into an error, and its redirects are not followed.
 */
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { escapeDn, escapeFilter, LdapError, RESULT, withLdap, type Entry } from '../lib/ldap';
import { readSchoolJson, schoolFetch, UnsafeAnswer } from '../lib/oidc';
import { isDnPattern, type HttpSettings, type LdapSettings } from '../lib/school-password-settings';
import { MINUTE, SECOND } from '../lib/time';
import { FAIL_LIMIT, FAIL_WINDOW } from './limits';
import { claimAt, readPerson, type SsoConfig } from './sso';

const TIMEOUT_MS = 8 * SECOND;
/** Passwords one school is asked about per minute. */
export const SCHOOL_PER_MINUTE = 120;
/** This many attempts in a row without an answer, and the school is left alone for the rest of the window. */
export const BREAKER_FAILURES = 5;
export const BREAKER_WINDOW_MS = 30 * SECOND;

export type SchoolAnswer =
  /** `person`: what the school said about them, read through the school's claim mapping. */
  | { is: 'right'; person: Record<string, unknown> }
  | { is: 'wrong' }
  /** `answered`: the school did speak, only not of the password. Some account names make a system answer so. */
  | { is: 'unreachable'; answered?: true };

const WRONG: SchoolAnswer = { is: 'wrong' };
const UNREACHABLE: SchoolAnswer = { is: 'unreachable' };
const UNCLEAR: SchoolAnswer = { is: 'unreachable', answered: true };
/** A status that is no answer about the password: from 500 on (and a redirect) the system itself is in trouble. */
const refusedWith = (status: number) => (status >= 400 && status < 500 ? UNCLEAR : UNREACHABLE);

/** What is sent as the account: the address, or what stands before its "@". A name typed without one is sent as it is. */
export function accountAt(config: SsoConfig, typed: string): string {
  const name = typed.trim().toLowerCase();
  const at = name.lastIndexOf('@');
  return config.password?.account === 'local' && at > 0 ? name.slice(0, at) : name;
}

/**
 * Printable ASCII without spaces. A directory ignores spaces and folds wide characters when it compares names, so anything else
 * could name one account in many ways and slip past its counter.
 */
const usableAccount = (account: string) => /^[\x21-\x7e]{1,254}$/.test(account);

async function askHttp(env: Env, p: HttpSettings, secret: string | null, account: string, password: string): Promise<SchoolAnswer> {
  const fields = { ...p.extra, [p.accountField]: account, [p.passwordField]: password };
  const headers: Record<string, string> = {
    'Content-Type': p.format === 'json' ? 'application/json' : 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (p.auth !== 'none') {
    if (!secret) return UNREACHABLE;
    if (p.auth === 'bearer') headers.Authorization = `Bearer ${secret}`;
    else if (p.headerName) headers[p.headerName] = secret;
  }
  const res = await schoolFetch(
    p.url,
    {
      method: 'POST',
      headers,
      body: p.format === 'json' ? JSON.stringify(fields) : new URLSearchParams(fields),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    env.SITE_ORIGIN,
  );
  if (p.wrongStatuses.includes(res.status) || !res.ok) {
    await res.body?.cancel();
    return p.wrongStatuses.includes(res.status) ? WRONG : refusedWith(res.status);
  }
  let data: unknown;
  try {
    data = await readSchoolJson<unknown>(res);
  } catch (e) {
    // With no field to look at, a 2xx is the answer, whatever it says.
    if (e instanceof UnsafeAnswer || p.successField) return UNREACHABLE;
  }
  const person = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  if (p.successField && String(claimAt(person, p.successField)) !== p.successValue) return WRONG;
  return { is: 'right', person };
}

async function askOauth(env: Env, config: SsoConfig, secret: string | null, username: string, password: string): Promise<SchoolAnswer> {
  const body = new URLSearchParams({ grant_type: 'password', username, password, scope: config.scopes, client_id: config.clientId });
  if (secret) body.set('client_secret', secret);
  const res = await schoolFetch(
    config.tokenEndpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    env.SITE_ORIGIN,
  );
  const tokens = await readSchoolJson<Record<string, unknown> | null>(res);
  if (!res.ok) return tokens?.error === 'invalid_grant' ? WRONG : refusedWith(res.status);
  return { is: 'right', person: await readPerson(env, config, tokens ?? {}, undefined) };
}

async function askLdap(
  config: SsoConfig,
  p: LdapSettings,
  secret: string | null,
  account: string,
  password: string,
): Promise<SchoolAnswer> {
  const attributes = [...new Set(Object.values(config.claims).filter((a): a is string => !!a))];
  // A function as the replacement: an account may hold "$", which a replacement string would read as a pattern of its own.
  const filter = p.filter.replaceAll('{account}', () => escapeFilter(account));
  /** The claim mapping reads the attributes by the names it was given, whatever case the server answers in. */
  const person = (entry: Entry | undefined): SchoolAnswer => ({
    is: 'right',
    person: Object.fromEntries(
      attributes.flatMap((name) => {
        const value = entry?.attributes.get(name.toLowerCase());
        return value === undefined ? [] : [[name, value]];
      }),
    ),
  });
  const refused = (code: number) => {
    if (code === RESULT.invalidCredentials || code === RESULT.noSuchObject) return WRONG;
    return UNCLEAR;
  };

  return withLdap(p.host, p.port, TIMEOUT_MS, async (session) => {
    if (p.bind === 'service') {
      if (!secret || !p.bindDn || !p.baseDn) return UNREACHABLE;
      if ((await session.bind(p.bindDn, secret)) !== RESULT.success) return UNREACHABLE;
      const found = await session.search({ base: p.baseDn, scope: 'subtree', filter, attributes });
      if (found.code !== RESULT.success || found.entries.length > 1) return UNCLEAR;
      const [entry] = found.entries;
      if (!entry) return WRONG;
      // An empty name with a password is no bind of this person's.
      if (!entry.dn) return UNREACHABLE;
      const code = await session.bind(entry.dn, password);
      return code === RESULT.success ? person(entry) : refused(code);
    }
    const pattern = p.pattern ?? '';
    const isDn = isDnPattern(pattern);
    // A name that is not a DN must not become one, or name another domain than the pattern does.
    if (!isDn && (/[\\,=/]/.test(account) || (pattern.includes('@') && account.includes('@')))) return WRONG;
    const name = pattern.replaceAll('{account}', () => (isDn ? escapeDn(account) : account));
    const code = await session.bind(name, password);
    if (code !== RESULT.success) return refused(code);
    if (!isDn && !p.baseDn) return person(undefined);
    const found = isDn
      ? await session.search({ base: name, scope: 'base', filter: '(objectClass=*)', attributes })
      : await session.search({ base: p.baseDn as string, scope: 'subtree', filter, attributes });
    return found.code === RESULT.success && found.entries.length === 1 ? person(found.entries[0]) : UNCLEAR;
  });
}

/** One question to the school. Never throws. */
export async function askSchool(
  env: Env,
  config: SsoConfig,
  secret: string | null,
  account: string,
  password: string,
): Promise<SchoolAnswer> {
  // Before anything else: an LDAP bind with an empty password "succeeds", as nobody.
  if (password === '' || !usableAccount(account)) return WRONG;
  const p = config.password;
  if (!p) return UNREACHABLE;
  try {
    if (p.kind === 'http') return await askHttp(env, p, secret, account, password);
    if (p.kind === 'oauth') return await askOauth(env, config, secret, account, password);
    return await askLdap(config, p, secret, account, password);
  } catch (e) {
    // Only messages of our own classes are fixed text; the runtime's could repeat a header or an address.
    const why = e instanceof UnsafeAnswer || e instanceof LdapError ? e.message : e instanceof AppError ? e.code : 'request failed';
    console.warn('school password check failed', config.schoolId, why);
    return UNREACHABLE;
  }
}

/**
 * Whether these settings take a password nobody has, for an account nobody has: such ones would open every account of the school.
 * Asked before settings go live. A school that does not answer now opens nothing, and is no reason to refuse.
 */
export async function takesAnyPassword(env: Env, config: SsoConfig, secret: string | null): Promise<boolean> {
  const account = accountAt(config, `probe-${randomToken(8).replace(/[^a-z0-9]/gi, '')}@${config.emailDomains[0] ?? ''}`);
  return (await askSchool(env, config, secret, account, randomToken())).is === 'right';
}

const counters = async (env: Env, name: string) => env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(await sha256Hex(name)));

/**
 * `askSchool` behind the school's protections (docs/18 §3): a place in the account's own counter is taken before the school is
 * asked, a school is asked a limited number of times a minute, and one that stopped answering is left alone for a while.
 * Throws `common.errThrottled` or `auth.errSchoolUnreachable`; answers right or wrong.
 */
export async function checkAtSchool(
  env: Env,
  config: SsoConfig,
  secret: () => Promise<string | null>,
  account: string,
  password: string,
): Promise<Exclude<SchoolAnswer, { is: 'unreachable' }>> {
  if (password === '' || !usableAccount(account)) return { is: 'wrong' };
  const own = await counters(env, `schoolpw-account:${config.schoolId}:${account}`);
  const school = await counters(env, `schoolpw-school:${config.schoolId}`);
  const down = () => new AppError('auth.errSchoolUnreachable');
  const failures = await school.taken('down');
  if (failures >= BREAKER_FAILURES) throw down();
  if (!(await own.reserve('tries', FAIL_LIMIT, FAIL_WINDOW))) throw new AppError('common.errThrottled');
  if (!(await school.reserve('asked', SCHOOL_PER_MINUTE, MINUTE))) {
    await own.release('tries');
    throw new AppError('common.errThrottled');
  }
  let answer: SchoolAnswer;
  try {
    const key = await secret();
    answer = await askSchool(env, config, key, account, password);
  } catch {
    answer = UNREACHABLE; // the stored secret opens with no key we have
  }
  if (answer.is === 'unreachable') {
    await own.release('tries'); // nobody said the password was wrong
    // Only silence counts: else a few odd names, typed on purpose, would close the school's sign-in for everybody.
    if (!answer.answered) await school.reserve('down', BREAKER_FAILURES, BREAKER_WINDOW_MS);
    throw down();
  }
  if (failures > 0) await school.forget('down');
  if (answer.is === 'right') await own.forget('tries');
  return answer;
}
