import { createDb, runBatch, type Statement } from '../db';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { CHALLENGE_RE, VERIFIER_RE, s256 } from '../lib/pkce';
import { MINUTE, SECOND, now } from '../lib/time';
import type { AuthContext, AuthUser, ClientId, Standing } from '../rpc/types';
import { audit, auditStatement, type AuditInput } from './audit';
import { readClient, type ClientRow } from './clients';
import { missingConsents, missingConsentsStatement, missingFromRows, type ConsentDocument } from './consents';
import { refuseIfRestricted } from './sanctions';
import { standingFor, standingStatements } from './standing';
import { findById, toAuthUser, touchProductStatement } from './users';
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

/** `known` is the row the caller already read in this call (the RPC `run()` guard): no second read. */
async function loadClient(env: Env, id: string, known?: ClientRow): Promise<ClientRow> {
  const client = known ?? (await readClient(env, id));
  if (!client || client.is_active !== 1) throw new AppError('auth.errInvalidRedirect');
  return client;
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

/**
 * Issue a one-time authorization code for a signed-in browser (docs/02-rpc-api.md §4.1). The redirect URI must equal a
 * registered one exactly. Terms are accepted before the code is issued, so a product that holds a code knows consent is done.
 */
export async function authorize(env: Env, session: AuthSession, input: AuthorizeInput): Promise<{ redirect: string }> {
  const client = await loadClient(env, input.clientId);
  const allowed = JSON.parse(client.redirect_uris) as string[];
  if (!allowed.includes(input.redirectUri)) throw new AppError('auth.errInvalidRedirect');
  if (!CHALLENGE_RE.test(input.codeChallenge)) throw new AppError('common.errValidation', { code_challenge: 'invalid' });

  // No `requireLiveUser` here: the session read behind `session` already joined users on is_active = 1 AND deleted_at IS NULL.
  const windows = [input.prompt === 'login' ? REAUTH_WINDOW : undefined, input.maxAge === undefined ? undefined : input.maxAge * SECOND];
  const limit = Math.min(...windows.filter((w): w is number => w !== undefined), Infinity);
  if (now() - session.authTime > limit) throw new AppError('auth.errRecentSignInRequired');
  if (input.require === 'passkey' && !session.amr.includes('passkey')) throw new AppError('auth.errSecondFactorRequired');
  const missing = await missingConsents(env, session.userId, client.consent_document);
  if (missing.length > 0) throw new AppError('auth.errConsentRequired', undefined, { documents: missing });

  const code = randomToken();
  const grant: CodeGrant = {
    userId: session.userId,
    clientId: client.id,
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
  await audit(env, { actorId: session.userId, actorKind: 'user', clientId: client.id, action: 'auth.code_issued' });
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
  const client = await loadClient(env, input.clientId);
  if (!(JSON.parse(client.redirect_uris) as string[]).includes(input.redirectUri)) throw new AppError('auth.errInvalidRedirect');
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
 * What a product needs once a person is signed in to it: remember the visit (and whether it is the first), write the audit row
 * if there is one, and list the terms still to accept. One batch, one round trip; the reads run after the writes in the batch.
 */
export async function recordProductVisit(
  env: Env,
  v: { userId: string; clientId: ClientId; consentDocument: ConsentDocument; at: number; audit?: AuditInput },
): Promise<{ isNewToProduct: boolean; consentsRequired: ConsentDocument[]; standing: Standing }> {
  const statements: Statement[] = [touchProductStatement(env, v.userId, v.clientId, v.at)];
  if (v.audit) statements.push((await auditStatement(env, v.audit)).statement);
  statements.push(missingConsentsStatement(env, v.userId, v.consentDocument));
  const read = standingStatements(env, v.userId, v.at);
  const results = await runBatch(createDb(env.UNIAUTH_DB), [...statements, ...read.statements]);
  const touched = (results[0] as { first_seen_at: number }[] | undefined)?.[0]?.first_seen_at;
  const terms = (results[statements.length - 1] ?? []) as { accepted: number }[];
  return {
    isNewToProduct: touched === v.at,
    consentsRequired: missingFromRows(terms, v.consentDocument),
    standing: standingFor(read.parse(results.slice(statements.length)), v.clientId, v.consentDocument),
  };
}

/** Redeem a code for the product named by the calling binding. Single use; every mismatch looks the same. */
export async function exchangeCode(
  env: Env,
  clientId: ClientId,
  input: { code: string; codeVerifier: string; redirectUri: string },
  known?: ClientRow,
): Promise<ExchangeResult> {
  if (!VERIFIER_RE.test(input.codeVerifier)) throw new AppError('auth.errInvalidCode');
  const raw = await (await codeStub(env, input.code)).take();
  if (!raw) throw new AppError('auth.errInvalidCode');
  const grant = JSON.parse(raw) as CodeGrant;
  if (grant.clientId !== clientId || grant.redirectUri !== input.redirectUri || grant.challenge !== (await s256(input.codeVerifier))) {
    throw new AppError('auth.errInvalidCode');
  }

  const row = await findById(env, grant.userId);
  if (!row || row.deleted_at !== null) throw new AppError('auth.errInvalidCode');
  await refuseIfRestricted(env, row);

  const client = await loadClient(env, clientId, known);
  const { isNewToProduct, consentsRequired, standing } = await recordProductVisit(env, {
    userId: row.id,
    clientId,
    consentDocument: client.consent_document,
    at: now(),
    audit: { actorId: row.id, actorKind: 'client', clientId, action: 'auth.code_exchanged' },
  });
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
    isNewToProduct,
    consentsRequired,
    standing,
  };
}
