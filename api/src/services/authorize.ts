import { eq, sql } from 'drizzle-orm';
import { clients, createDb, firstRow, outer, type Statement, users } from '../db';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { oneWrite } from '../lib/oneWrite';
import { CHALLENGE_RE, VERIFIER_RE, s256 } from '../lib/pkce';
import { MINUTE, SECOND, now } from '../lib/time';
import type { AuthContext, AuthUser, ClientId, Standing } from '../rpc/types';
import { audit, auditStatement } from './audit';
import { clientActive, clientRedirectUris } from '../lib/client-config';
import { readClient, readWithClient } from './clients';
import { missingConsentsStatement, missingFromRows, type ConsentDocument } from './consents';
import { refuseIfRestricted } from './sanctions';
import { missingTerms, readStandingRaw, standingFor, standingStatements, type StandingRaw } from './standing';
import { findByIdStatement, toAuthUser, touchProductStatement } from './users';
import type { AuthSession, SchoolClaims } from './sessions';

export const CODE_TTL = 60 * SECOND;
/** `prompt=login` accepts only a sign-in this recent: the page makes the user sign in again, and this is the server-side proof. */
export const REAUTH_WINDOW = 2 * MINUTE;

interface CodeGrant {
  userId: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  authTime: number;
  amr: AuthContext['amr'];
  school?: SchoolClaims;
  nonce?: string;
}

const codeStub = async (env: Env, code: string) => env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(await sha256Hex(code)));

export interface AuthorizeInput {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  nonce?: string | undefined;
  prompt?: 'login' | undefined;
  /** Seconds: refuse a sign-in older than this (RFC 6749 / OIDC max_age). */
  maxAge?: number | undefined;
  /**
   * `passkey`: only a browser session that was proven with a passkey may be given a code (docs/08 §D.1). The proof is the session's own
   * `amr`, recorded by the server; the hosted page reacts to `auth.errSecondFactorRequired` by asking for the passkey. Lets a
   * product send people whose browser cannot use related-origin passkeys (Firefox) through this site's own origin.
   */
  require?: 'passkey' | undefined;
}

/** What `authorize` asks the database, as columns of the person's `users` row: the route reads them with its session. */
export function authorizeColumns(env: Env, clientId: string) {
  const document = sql`(SELECT ${clients.consentDocument} FROM ${clients} WHERE ${clients.id} = ${clientId})`;
  return {
    /** The product's own terms; null: there is no such product. */
    document: sql<ConsentDocument | null>`${document}`,
    /** `missingConsentsStatement`'s `accepted`, in its order. */
    accepted: sql<string>`(SELECT json_agg(t.accepted ORDER BY t.ord)::text FROM ${missingConsentsStatement(env, outer(users.id), document)} AS t(ord, accepted))`,
  };
}
export interface AuthorizeRead {
  document: ConsentDocument | null;
  accepted: string;
}

/**
 * Issue a one-time authorization code for a signed-in browser (docs/02-rpc-api.md §4.1). The redirect URI must equal a
 * registered one exactly. Terms are accepted before the code is issued, so a product that holds a code knows consent is done.
 * `known`: `authorizeColumns` for this client, read with the session.
 */
export async function authorize(
  env: Env,
  session: AuthSession,
  input: AuthorizeInput,
  known?: AuthorizeRead,
): Promise<{ redirect: string }> {
  const read =
    known ??
    (await createDb(env.UNIAUTH_DB)
      .select(authorizeColumns(env, input.clientId))
      .from(users)
      .where(eq(users.id, session.userId))
      .then(firstRow));
  if (!read?.document || !clientActive(env, input.clientId)) throw new AppError('auth.errInvalidRedirect');
  if (!clientRedirectUris(env, input.clientId).includes(input.redirectUri)) throw new AppError('auth.errInvalidRedirect');
  if (!CHALLENGE_RE.test(input.codeChallenge)) throw new AppError('common.errValidation', { code_challenge: 'invalid' });

  // No `requireLiveUser` here: the session read behind `session` already joined users on is_active = 1 AND deleted_at IS NULL.
  const windows = [input.prompt === 'login' ? REAUTH_WINDOW : undefined, input.maxAge === undefined ? undefined : input.maxAge * SECOND];
  const limit = Math.min(...windows.filter((w): w is number => w !== undefined), Infinity);
  if (now() - session.authTime > limit) throw new AppError('auth.errRecentSignInRequired');
  if (input.require === 'passkey' && !session.amr.includes('passkey')) throw new AppError('auth.errSecondFactorRequired');
  const missing = missingFromRows(
    (JSON.parse(read.accepted) as number[]).map((accepted) => ({ accepted })),
    read.document,
  );
  if (missing.length > 0) throw new AppError('auth.errConsentRequired', undefined, { documents: missing });

  const code = randomToken();
  const grant: CodeGrant = {
    userId: session.userId,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    challenge: input.codeChallenge,
    authTime: session.authTime,
    amr: session.amr,
    ...(session.school ? { school: session.school } : {}),
    ...(input.nonce ? { nonce: input.nonce } : {}),
  };
  await (await codeStub(env, code)).put(JSON.stringify(grant), CODE_TTL);

  const url = new URL(input.redirectUri);
  url.searchParams.set('code', code);
  url.searchParams.set('state', input.state);
  await audit(env, { actorId: session.userId, actorKind: 'user', clientId: input.clientId, action: 'auth.code_issued' });
  return { redirect: url.toString() };
}

/**
 * The person declined on the hosted page ("Cancel, back to the product"): the address to send them back to, with
 * `error=access_denied` and the product's `state` (RFC 6749 §4.1.2.1). The redirect URI must be a registered one, as for a code,
 * so the page is never an open redirect. One read, no write: nothing is issued or recorded.
 */
export async function cancelAuthorize(
  env: Env,
  input: { clientId: string; redirectUri: string; state: string },
): Promise<{ redirect: string }> {
  const client = await readClient(env, input.clientId);
  if (!client || !clientRedirectUris(env, client.id).includes(input.redirectUri)) throw new AppError('auth.errInvalidRedirect');
  const url = new URL(input.redirectUri);
  url.searchParams.set('error', 'access_denied');
  url.searchParams.set('state', input.state);
  return { redirect: url.toString() };
}

export interface ExchangeResult {
  user: AuthUser;
  ctx: AuthContext & { nonce?: string };
  isNewToProduct: boolean;
  consentsRequired: ConsentDocument[];
  /** The person's standing for this product right now (docs/11 §5): mirror it, no `getStanding` is needed after a sign-in. */
  standing: Standing;
}

/**
 * What a product needs once a person is signed in to it: remember the visit (and whether it is the first) in one statement with
 * `writes` (the sign-in's own, the audit row), and list the terms still to accept. `known`: a standing this call read itself, used
 * for a returning person; neither the visit nor those writes change one.
 */
export async function recordProductVisit(
  env: Env,
  v: { userId: string; clientId: ClientId; consentDocument: ConsentDocument; at: number; writes: Statement[] },
  known?: StandingRaw,
): Promise<{ isNewToProduct: boolean; consentsRequired: ConsentDocument[]; standing: Standing }> {
  const touched = (await oneWrite(
    createDb(env.UNIAUTH_DB),
    [touchProductStatement(env, v.userId, v.clientId, v.at), ...v.writes],
    sql`SELECT first_seen_at FROM w0`,
  )) as { first_seen_at: number }[];
  const isNewToProduct = touched[0]?.first_seen_at === v.at;
  // First visit: a change made since `known` was read did not tell this product, which was not on the person's list yet. Read again now
  // that it is; any later change sends its event.
  const raw = known && !isNewToProduct ? known : await readStandingRaw(env, v.userId);
  return {
    isNewToProduct,
    consentsRequired: missingTerms(raw, v.consentDocument),
    standing: standingFor(raw, v.clientId, v.consentDocument),
  };
}

/** Redeem a code for the product named by the calling binding. Single use; every mismatch looks the same. */
export async function exchangeCode(
  env: Env,
  clientId: ClientId,
  input: { code: string; codeVerifier: string; redirectUri: string },
): Promise<ExchangeResult> {
  if (!VERIFIER_RE.test(input.codeVerifier)) throw new AppError('auth.errInvalidCode');
  const raw = await (await codeStub(env, input.code)).take();
  if (!raw) throw new AppError('auth.errInvalidCode');
  const grant = JSON.parse(raw) as CodeGrant;
  if (grant.clientId !== clientId || grant.redirectUri !== input.redirectUri || grant.challenge !== (await s256(input.codeVerifier))) {
    throw new AppError('auth.errInvalidCode');
  }

  // The product's own row, the account and its standing: one statement.
  const at = now();
  const read = standingStatements(env, grant.userId, at);
  const { client, rows } = await readWithClient(env, clientId, [findByIdStatement(env, grant.userId), ...read.statements]);
  const row = rows[0][0];
  if (!row || row.deleted_at !== null) throw new AppError('auth.errInvalidCode');
  const active = row.is_active === 1;
  await refuseIfRestricted(env, row);

  const visit = await recordProductVisit(
    env,
    {
      userId: row.id,
      clientId,
      consentDocument: client.consent_document,
      at,
      writes: [(await auditStatement(env, { actorId: row.id, actorKind: 'client', clientId, action: 'auth.code_exchanged' })).statement],
    },
    // Not active and still here: an ended suspension was just settled, so what was read is no longer the standing.
    active ? read.parse(rows.slice(1)) : undefined,
  );
  return {
    user: toAuthUser(row),
    ctx: {
      authTime: grant.authTime,
      amr: grant.amr,
      ...(grant.school
        ? {
            schoolId: grant.school.schoolId,
            schoolClaims: {
              ...(grant.school.affiliation ? { affiliation: grant.school.affiliation } : {}),
            },
          }
        : {}),
      ...(grant.nonce ? { nonce: grant.nonce } : {}),
    },
    ...visit,
  };
}
