/**
 * Error model (docs/02-rpc-api.md §2.1). HTTP body: { error: { code, fields? } }.
 * Codes are `<domain>.err<Name>`, the same naming as UniCou so the apps can pass them through unchanged.
 * Business errors cross the service binding as values (Result), not as exceptions.
 */
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { describeError } from './describeError';

export const ERROR_CODES = {
  'common.errNotFound': 404,
  'common.errValidation': 400,
  'common.errForbidden': 403,
  'common.errForbiddenOrigin': 403,
  /** A cookie-authenticated write whose body is not application/json (middleware/origin.ts). */
  'common.errUnsupportedMediaType': 415,
  'common.errUnauthorized': 401,
  'common.errThrottled': 429,
  'common.errConflict': 409,
  'common.errInternal': 500,
  'common.errUnavailable': 503,

  'auth.errInvalidCredentials': 401,
  'auth.errSessionExpired': 401,
  'auth.errRecentSignInRequired': 401,
  /** The staff console's own, shorter session lifetime ran out (absolute or idle); signing in again starts a new one. */
  'auth.errStaffSessionExpired': 401,
  'auth.errAccountDisabled': 403,
  /** A ban or suspension (or security lock) is in force; `extra` carries { kind, reasonCode, publicNote, expiresAt, appealUrl }. */
  'auth.errAccountRestricted': 403,
  'auth.errTurnstileFailed': 400,
  'auth.errInvalidCode': 400,
  'auth.errInvalidRedirect': 400,
  'auth.errConsentRequired': 403,
  'auth.errSecondFactorRequired': 403,
  'auth.errTokenInvalid': 400,
  'auth.errIdTokenInvalid': 401,
  'auth.errProviderNotConfigured': 503,
  'auth.errEmailUnverified': 403,
  'auth.errGoogleAccountMismatch': 409,
  'auth.errAppleAccountMismatch': 409,
  'auth.errRebindTokenInvalid': 400,
  'auth.errIdentityTaken': 409,
  'auth.errLastSignInMethod': 409,
  'auth.errSchoolSsoFailed': 401,
  'auth.errSchoolSsoNoEmail': 400,
  'auth.errSchoolSsoUnavailable': 404,
  /** The system a school's password is checked at does not answer (or is set up wrongly): not a wrong password. */
  'auth.errSchoolUnreachable': 503,
  'auth.errPasskeyChallenge': 400,
  'auth.errPasskeyFailed': 401,
  'auth.errPasskeyLimit': 409,
  'auth.errPasskeyNeeded': 409,
  /** Production: a person who holds a staff role must keep one sign-in method that is not a password. */
  'auth.errStaffPasskeyRequired': 409,
  /** Production: staff with Google, Apple or a school linked (and no passkey for a second step) cannot sign in by password. */
  'auth.errStaffPasswordSignIn': 403,
  /** Production: a matching address does not link a provider to a staff account; they sign in and link it themselves. */
  'auth.errStaffLinkFirst': 403,
  'auth.errPasswordNotSet': 409,
  'users.errEmailTaken': 409,

  // School verification (docs/06-school-verification.md §3.1)
  'school.errUnknownSchool': 400,
  'school.errNotSupported': 400,
  'school.errEmailTaken': 409,
  'school.errAlreadyVerified': 409,
  'school.errNotVerified': 409,
  'school.errPending': 409,
  'school.errNoPending': 409,
  'school.errInvalidStudentNumber': 400,
  'school.errLockedByVerification': 409,
  'school.errNoEmailToRenew': 409,
  'school.errImageType': 400,
  'school.errImageTooLarge': 413,
  'school.errImageInvalid': 400,
  'school.errGoogleDomain': 400,
  'school.errAlreadyDecided': 409,
  'school.errStudentNumberTaken': 409,

  // Staff roles (docs/07-admin-roles.md)
  'admin.errRegionForbidden': 403,
  'admin.errLastPlatformAdmin': 409,
  'admin.errLastSchoolOwner': 409,
  'admin.errInviteInvalid': 400,
  'admin.errInviteOtherAddress': 409,
  'admin.errInviteLimit': 409,
  /** A school turns its sign-in on before a platform admin approved any settings. */
  'admin.errSsoNotApproved': 409,

  'users.errUsernameTaken': 409,
  'users.errUsernameReserved': 409,
  'users.errUsernameCooldown': 429,
} as const satisfies Record<string, ContentfulStatusCode>;

export type ErrorCode = keyof typeof ERROR_CODES;

export class AppError extends Error {
  readonly status: ContentfulStatusCode;
  constructor(
    readonly code: ErrorCode,
    readonly fields?: Record<string, string>,
    readonly extra?: Record<string, unknown>,
  ) {
    super(code);
    this.status = ERROR_CODES[code];
  }
}

export type Ok<T> = { ok: true; data: T };
export type Err = {
  ok: false;
  code: ErrorCode;
  status: number;
  fields?: Record<string, string>;
  retryAfterSec?: number;
  /** Structured detail the caller needs (e.g. `documents`, later `rebindToken`). Must be structured-cloneable. */
  extra?: Record<string, unknown>;
};
export type Result<T> = Ok<T> | Err;

export const ok = <T>(data: T): Ok<T> => ({ ok: true, data });
export const err = (code: ErrorCode, fields?: Record<string, string>, extra?: Record<string, unknown>): Err => ({
  ok: false,
  code,
  status: ERROR_CODES[code],
  ...(fields ? { fields } : {}),
  ...(extra ? { extra } : {}),
});

/** Run a service function and turn a thrown AppError into a Result (used by the RPC layer). */
export async function toResult<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return ok(await fn());
  } catch (e) {
    if (e instanceof AppError) return err(e.code, e.fields, e.extra);
    // Not the caller's mistake: keep the details (SQL, stack) in our logs, give the product a plain answer.
    console.error('rpc failed', describeError(e));
    return err('common.errInternal');
  }
}
