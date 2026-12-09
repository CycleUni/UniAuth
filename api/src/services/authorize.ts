import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { CHALLENGE_RE, VERIFIER_RE, s256 } from '../lib/pkce';
import { MINUTE, SECOND, now } from '../lib/time';
import type { AuthContext, AuthUser, ClientId } from '../rpc/types';
import { audit } from './audit';
import { missingConsents, type ConsentDocument } from './consents';
import { findById, requireLiveUser, toAuthUser, touchProduct } from './users';
import type { AuthSession, SchoolClaims } from './sessions';

export const CODE_TTL = 60 * SECOND;
/** `prompt=login` accepts only a sign-in this recent: the page makes the user sign in again, and this is the server-side proof. */
export const REAUTH_WINDOW = 2 * MINUTE;

interface ClientRow {
  id: ClientId;
  redirect_uris: string;
  consent_document: ConsentDocument;
  is_active: number;
}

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

async function loadClient(env: Env, id: string): Promise<ClientRow> {
  const client = await env.UNIAUTH_DB.prepare('SELECT id, redirect_uris, consent_document, is_active FROM clients WHERE id = ?')
    .bind(id)
    .first<ClientRow>();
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

  await requireLiveUser(env, session.userId);
  const windows = [input.prompt === 'login' ? REAUTH_WINDOW : undefined, input.maxAge === undefined ? undefined : input.maxAge * SECOND];
  const limit = Math.min(...windows.filter((w): w is number => w !== undefined), Infinity);
  if (now() - session.authTime > limit) throw new AppError('auth.errRecentSignInRequired');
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

export interface ExchangeResult {
  user: AuthUser;
  ctx: AuthContext & { nonce?: string };
  isNewToProduct: boolean;
  consentsRequired: ConsentDocument[];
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

  const row = await findById(env, grant.userId);
  if (!row || row.deleted_at !== null) throw new AppError('auth.errInvalidCode');
  if (row.is_active !== 1) throw new AppError('auth.errAccountDisabled');

  const client = await loadClient(env, clientId);
  const isNewToProduct = await touchProduct(env, row.id, clientId, now());
  await audit(env, { actorId: row.id, actorKind: 'client', clientId, action: 'auth.code_exchanged' });
  return {
    user: toAuthUser(row),
    ctx: {
      authTime: grant.authTime,
      amr: grant.amr,
      ...(grant.school
        ? {
            schoolId: grant.school.schoolId,
            schoolClaims: {
              ...(grant.school.studentNo ? { studentNo: grant.school.studentNo } : {}),
              ...(grant.school.affiliation ? { affiliation: grant.school.affiliation } : {}),
            },
          }
        : {}),
      ...(grant.nonce ? { nonce: grant.nonce } : {}),
    },
    isNewToProduct,
    consentsRequired: await missingConsents(env, row.id, client.consent_document),
  };
}
