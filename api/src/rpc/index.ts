/**
 * RPC surface for the products (docs/02-rpc-api.md §2–3). Each product binds to its own entrypoint class, so the
 * client identity is fixed by the binding and cannot be claimed by the caller:
 *   "services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }]
 *
 * Business errors come back as values (`Result`), never as exceptions. Methods are thin wrappers over src/services/*.
 */
import { withDb, type Statement } from '../db';
import { WorkerEntrypoint } from 'cloudflare:workers';
import * as z from 'zod';
import type { Env } from '../env';
import { shownAvatar } from '../lib/avatar';
import { AppError, ok, toResult, type Result } from '../lib/errors';
import { now } from '../lib/time';
import { normalizeEmail, parse } from '../lib/validate';
import { exchangeCode, recordProductVisit, type ExchangeResult } from '../services/authorize';
import { clientActive, clientAudiences } from '../lib/client-config';
import { readWithClient, type ClientRow } from '../services/clients';
import { acceptConsents, DOCUMENTS, termsStatement, versionIn, type ConsentDocument } from '../services/consents';
import { passwordSignIn, recordSignIn } from '../services/signin';
import {
  asAuthentication,
  asRegistration,
  authenticationResponse,
  deletePasskeyFor,
  listPasskeys,
  loginOptions,
  loginWithPasskey,
  registrationOptionsFor,
  registrationResponse,
  renamePasskey,
  verifyRegistrationFor,
} from '../services/passkeys';
import { ipLimit, keyLimit } from '../services/limits';
import { ackMerge } from '../services/merge';
import { createInvite, createInvites, extendInvites } from '../services/invites';
import { ssoSchoolsStatement } from '../services/sso';
import {
  cancelStudentIdVerification,
  confirmSchoolEmail,
  declareSchool,
  getSchoolStatus,
  getSchoolStatuses,
  startSchoolEmailVerification,
  submitStudentIdVerification,
  unbindSchoolVerification,
  verifySchoolEmailWithGoogle,
} from '../services/school-verification';
import { checkProductStaff, productStaff } from '../services/staff';
import { missingTerms, readStanding, readStandingRaw, standingFor, standingResultFor, type StandingRaw } from '../services/standing';
import { getSchool, listSchools, matchSchoolByEmail } from '../services/schools';
import { pickMailLang } from '../mail/locales';
import { MAIL_LANGS } from '../mail/types';
import { passwordSchema, register, requestPasswordReset } from '../services/accounts';
import { idTokenSignIn, rebind, type Provider } from '../services/idsignin';
import type { UserRow } from '../services/users';
import type { Amr } from './types';
import { checkSession } from '../services/sessions';
import {
  authStateForProduct,
  changePasswordForProduct,
  reauthForProduct,
  setInitialUsernameForProduct,
  setLocaleForProduct,
} from '../services/profile';
import { ensureProduct, toAuthUser, visibleIdByUsername, visibleProfileStatements, visibleStatement } from '../services/users';
import type { AuthUser, ClientId, InviteResult, SessionCheck, SetLocaleResult, Standing, StandingResult } from './types';

const passwordInput = z.object({
  email: z.string().min(3).max(254),
  password: z.string().min(1).max(256),
  turnstileToken: z.string().max(2048).optional(),
  clientIp: z.string().max(64).optional(),
});
const idTokenInput = z.object({
  provider: z.enum(['google', 'apple']),
  credential: z.string().min(1).max(8192),
  nonce: z.string().max(256).optional(),
  name: z.string().max(100).optional(),
  givenName: z.string().max(100).optional(),
  familyName: z.string().max(100).optional(),
  clientIp: z.string().max(64).optional(),
  // The language the person is signing in in; stored when this sign-in creates or claims the account.
  locale: z.string().max(16).optional(),
});
const proofSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('password'), password: z.string().min(1).max(256) }),
  z.object({ type: z.literal('google'), credential: z.string().min(1).max(8192), nonce: z.string().max(256).optional() }),
  z.object({ type: z.literal('apple'), credential: z.string().min(1).max(8192), nonce: z.string().max(256).optional() }),
]);
const rebindInput = z.object({ rebindToken: z.string().min(1).max(256), proof: proofSchema, clientIp: z.string().max(64).optional() });
const registerInput = z.object({
  email: z.email().max(254),
  password: passwordSchema,
  displayName: z.string().trim().min(1).max(50),
  turnstileToken: z.string().max(2048).optional(),
  clientIp: z.string().max(64).optional(),
  locale: z.string().max(16).optional(),
});
const forgotInput = z.object({
  email: z.string().min(3).max(254),
  turnstileToken: z.string().max(2048).optional(),
  clientIp: z.string().max(64).optional(),
  locale: z.string().max(16).optional(),
});
const changePasswordInput = z.object({
  userId: z.string().min(1).max(64),
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
  locale: z.string().max(16).optional(),
});
const setInitialUsernameInput = z.object({ userId: z.string().min(1).max(64), username: z.string().min(1).max(40) });
const setLocaleInput = z.object({ userId: z.string().min(1).max(64), locale: z.enum(MAIL_LANGS) });
const originField = z.string().min(1).max(256);
const passkeyOptionsInput = z.object({ origin: originField.optional(), clientIp: z.string().max(64).optional() });
const passkeySignInInput = z.object({
  challengeId: z.string().min(1).max(128),
  response: authenticationResponse,
  origin: originField,
  clientIp: z.string().max(64).optional(),
  turnstileToken: z.string().max(2048).optional(), // accepted, not required: a passkey is not guessable, like the HTTP route
});
const reauthProofInput = z.object({
  userId: z.string().min(1).max(64),
  proof: z.discriminatedUnion('type', [
    ...proofSchema.options,
    z.object({
      type: z.literal('passkey'),
      challengeId: z.string().min(1).max(128),
      response: authenticationResponse,
      origin: originField,
    }),
  ]),
});
const userIdField = z.string().min(1).max(64);
const passkeyIdField = z.string().min(1).max(1024);
const passkeyRegOptionsInput = z.object({ userId: userIdField, origin: originField });
const passkeyRegVerifyInput = z.object({
  userId: userIdField,
  challengeId: z.string().min(1).max(128),
  response: registrationResponse,
  origin: originField,
  name: z.string().max(60).optional(),
  locale: z.string().max(16).optional(),
});
const passkeyRenameInput = z.object({ userId: userIdField, id: passkeyIdField, name: z.string().min(1).max(60) });
const passkeyDeleteInput = z.object({ userId: userIdField, id: passkeyIdField });
const exchangeInput = z.object({ code: z.string().min(1).max(256), codeVerifier: z.string(), redirectUri: z.url() });
const idInput = z.object({ userId: z.string().min(1).max(64) });
const profilesInput = z.object({ userIds: z.array(z.string().min(1).max(64)).max(200) });
const inviteInput = z.object({
  email: z.string().min(3).max(254),
  displayName: z.string().max(50).optional(),
  expiresAt: z.number().int().positive().optional(),
  // The invite source's language (the course's or the inviter's), when the product knows it.
  locale: z.string().max(16).optional(),
});
const invitesInput = z.object({
  invites: z.array(inviteInput.pick({ email: true, displayName: true })).max(200),
  expiresAt: inviteInput.shape.expiresAt,
  locale: inviteInput.shape.locale,
});
const extendInvitesInput = z.object({ userIds: z.array(userIdField).max(500), expiresAt: z.number().int() });
const consentsInput = z.object({
  userId: z.string().min(1).max(64),
  documents: z
    .array(z.object({ document: z.enum(DOCUMENTS), version: z.string().min(1).max(32) }))
    .min(1)
    .max(3),
});
const ackInput = z.object({ requestId: z.string().min(1).max(64), ok: z.boolean(), reason: z.string().max(200).optional() });
const schoolsInput = z.object({ regionCode: z.string().max(8).optional(), since: z.number().int().min(0).optional() });
const schoolIdInput = z.object({ id: z.string().min(3).max(40) });
const emailInput = z.object({ email: z.string().min(3).max(254) });
const regionInput = z.object({ regionCode: z.string().min(2).max(8) });
const usernameInput = z.object({ username: z.string().min(1).max(40) });
const checkStaffInput = z.object({
  userId: z.string().min(1).max(64),
  permission: z.string().min(3).max(40),
  regionCode: z.string().min(2).max(8).optional(),
  schoolId: z.string().min(3).max(40).optional(),
});

const schoolStatusInput = z.object({ userId: z.string().min(1).max(64), regionCode: regionInput.shape.regionCode.optional() });
const schoolStatusesInput = z.object({
  userIds: z.array(z.string().min(1).max(64)).max(200),
  regionCode: regionInput.shape.regionCode.optional(),
});
const declareSchoolInput = z.object({
  userId: z.string().min(1).max(64),
  regionCode: regionInput.shape.regionCode,
  schoolId: schoolIdInput.shape.id.nullable().optional(),
  skip: z.boolean().optional(),
});
const startSchoolEmailInput = z.object({
  userId: z.string().min(1).max(64),
  eduEmail: z.email().max(254).optional(),
  regionCode: regionInput.shape.regionCode.optional(),
  locale: z.string().max(16).optional(),
});
const confirmSchoolEmailInput = z.object({ id: z.string().min(1).max(64), token: z.string().min(1).max(256) });
const schoolGoogleInput = z.object({
  userId: z.string().min(1).max(64),
  credential: z.string().min(1).max(8192),
  nonce: z.string().max(256).optional(),
});
const schoolRegionInput = z.object({ userId: z.string().min(1).max(64), regionCode: regionInput.shape.regionCode });
const studentIdInput = z.object({
  userId: z.string().min(1).max(64),
  schoolId: schoolIdInput.shape.id,
  studentNumber: z.string().max(40),
  contentType: z.string().max(64),
  image: z.union([z.instanceof(Uint8Array), z.instanceof(ArrayBuffer)]),
});

export interface PublicProfile {
  displayName: string;
  username: string | null;
  avatarUrl: string | null;
}

abstract class ClientRpc extends WorkerEntrypoint<Env> {
  abstract readonly clientId: ClientId;

  /** Connectivity check; returns the identity this binding resolved to. */
  ping(): Result<{ client: ClientId; env: Env['ENVIRONMENT'] }> {
    return ok({ client: this.clientId, env: this.env.ENVIRONMENT });
  }

  /** Native apps: the product backend forwards the user's e-mail and password. Turnstile and rate limits are enforced here. */
  signInWithPassword(input: unknown): Promise<Result<ExchangeResult>> {
    return this.run(async () => {
      const i = parse(passwordInput, input);
      const pending: Statement[] = [];
      const { user, amr } = await passwordSignIn(this.env, {
        ...i,
        ip: i.clientIp,
        clientId: this.clientId,
        email: normalizeEmail(i.email),
        pending,
      });
      return this.productResult(user, amr, pending);
    });
  }

  /**
   * Passkeys (RP ID cycleuni.com). The product's page runs the WebAuthn ceremony at its own origin, which works when that
   * origin is in this client's `CLIENT_ORIGINS` (published at /.well-known/webauthn); `origin` is the browser origin the
   * product saw and must match one of them exactly or SITE_ORIGIN. Discoverable credentials, user verification required.
   */
  passkeyLoginOptions(input: unknown): Promise<Result<{ challengeId: string; options: unknown }>> {
    return this.run(async () => {
      const i = parse(passkeyOptionsInput, input ?? {});
      await ipLimit(this.env, i.clientIp);
      return loginOptions(this.env, { clientId: this.clientId, origin: i.origin });
    });
  }

  /** A passkey alone signs in (possession plus user verification), also for accounts that require one as the second step. */
  signInWithPasskey(input: unknown): Promise<Result<ExchangeResult>> {
    return this.run(async () => {
      const i = parse(passkeySignInInput, input);
      await ipLimit(this.env, i.clientIp);
      const pending: Statement[] = [];
      const user = await loginWithPasskey(
        this.env,
        { challengeId: i.challengeId, response: asAuthentication(i.response), pending },
        { clientId: this.clientId, origin: i.origin },
      );
      await recordSignIn(this.env, user, ['passkey'], { ip: i.clientIp, pending });
      return this.productResult(user, 'passkey', pending);
    });
  }

  /** Management for a signed-in person; like changePassword, the product checked its own session is recent. */
  listPasskeys(input: unknown) {
    return this.run(async () => ({ passkeys: await listPasskeys(this.env, parse(idInput, input).userId) }));
  }

  passkeyRegistrationOptions(input: unknown) {
    return this.run(async () => {
      const i = parse(passkeyRegOptionsInput, input);
      await keyLimit(this.env, `passkey:${i.userId}`);
      return registrationOptionsFor(this.env, i.userId, {
        clientId: this.clientId,
        origin: i.origin,
      });
    });
  }

  verifyPasskeyRegistration(input: unknown) {
    return this.run(async (client) => {
      const i = parse(passkeyRegVerifyInput, input);
      await keyLimit(this.env, `passkey:${i.userId}`);
      let known: StandingRaw | undefined;
      const out = await verifyRegistrationFor(
        this.env,
        i.userId,
        { challengeId: i.challengeId, response: asRegistration(i.response), name: i.name, locale: i.locale },
        { clientId: this.clientId, origin: i.origin },
        (raw) => {
          known = raw;
        },
      );
      // A staff member's powers wake up with the first passkey: the answer carries the new standing.
      return this.withStanding(client, i.userId, out, known);
    });
  }

  renamePasskey(input: unknown) {
    return this.run(async () => {
      const i = parse(passkeyRenameInput, input);
      await keyLimit(this.env, `passkey:${i.userId}`);
      return renamePasskey(this.env, i.userId, i.id, i.name);
    });
  }

  deletePasskey(input: unknown): Promise<Result<{ status: 'deleted' }>> {
    return this.run(async () => {
      const i = parse(passkeyDeleteInput, input);
      await keyLimit(this.env, `passkey:${i.userId}`);
      await deletePasskeyFor(this.env, i.userId, i.id);
      return { status: 'deleted' as const };
    });
  }

  // ── school verification (docs/06-school-verification.md): the product vouches for `userId`, like changePassword ──

  /** One person's whole school state, for their own screen: declared schools, verifications (with address and number), latest student-ID requests. */
  getSchoolStatus(input: unknown) {
    return this.run(async () => {
      const i = parse(schoolStatusInput, input);
      return getSchoolStatus(this.env, i.userId, i.regionCode);
    });
  }

  /** Other people's badges in bulk: live verifications and declared schools only; no addresses, no student numbers. */
  getSchoolStatuses(input: unknown) {
    return this.run(async () => {
      const i = parse(schoolStatusesInput, input);
      return getSchoolStatuses(this.env, i.userIds, i.regionCode);
    });
  }

  /** Declare (or clear with `schoolId: null`) the school in a region; `skip: true` only records that the person was asked. */
  declareSchool(input: unknown) {
    return this.run(async (client) => {
      const i = parse(declareSchoolInput, input);
      if (i.skip !== true && i.schoolId === undefined) throw new AppError('common.errValidation', { schoolId: 'required' });
      let known: StandingRaw | undefined;
      const out = await declareSchool(
        this.env,
        this.clientId,
        {
          userId: i.userId,
          regionCode: i.regionCode,
          schoolId: i.schoolId ?? null,
          skip: i.skip,
        },
        (raw) => {
          known = raw;
        },
      );
      return this.withStanding(client, i.userId, out, known);
    });
  }

  /** Mail a link to a campus address, verify at once when it is the account's own confirmed address, or (no `eduEmail`, with `regionCode`) renew the bound one. */
  startSchoolEmailVerification(input: unknown) {
    return this.run(async (client) => {
      const i = parse(startSchoolEmailInput, input);
      let known: StandingRaw | undefined;
      const out = await startSchoolEmailVerification(this.env, this.clientId, i, (raw) => {
        known = raw;
      });
      // Verified on the spot: the standing changed with this call (the mailed-link case changes nothing yet).
      return out.status === 'verified' ? this.withStanding(client, i.userId, out, known) : out;
    });
  }

  /** The person followed the mailed link (products that host their own page; the hosted page uses HTTP). */
  confirmSchoolEmail(input: unknown) {
    return this.run(async () => confirmSchoolEmail(this.env, parse(confirmSchoolEmailInput, input)));
  }

  /** A campus Google account proves the address (verified against this product's `CLIENT_GOOGLE_AUDIENCES`). */
  verifySchoolEmailWithGoogle(input: unknown) {
    return this.run(async (client) => {
      const i = parse(schoolGoogleInput, input);
      let known: StandingRaw | undefined;
      const out = await verifySchoolEmailWithGoogle(
        this.env,
        this.clientId,
        {
          userId: i.userId,
          credential: i.credential,
          nonce: i.nonce,
          audiences: this.audiences().google,
        },
        (raw) => {
          known = raw;
        },
      );
      return this.withStanding(client, i.userId, out, known);
    });
  }

  unbindSchoolVerification(input: unknown): Promise<Result<{ status: 'unbound'; standing: Standing }>> {
    return this.run(async (client) => {
      const i = parse(schoolRegionInput, input);
      let known: StandingRaw | undefined;
      await unbindSchoolVerification(this.env, this.clientId, i, (raw) => {
        known = raw;
      });
      return this.withStanding(client, i.userId, { status: 'unbound' as const }, known);
    });
  }

  /** Upload and file a student-ID request in one call (the product checks its own policy first). Image bytes never come back through RPC. */
  submitStudentIdVerification(input: unknown) {
    return this.run(async () => submitStudentIdVerification(this.env, this.clientId, parse(studentIdInput, input)));
  }

  cancelStudentIdVerification(input: unknown): Promise<Result<{ status: 'cancelled' }>> {
    return this.run(async () => {
      await cancelStudentIdVerification(this.env, this.clientId, parse(schoolRegionInput, input));
      return { status: 'cancelled' as const };
    });
  }

  // ── staff roles (docs/07-admin-roles.md): this product's own roles only; the product keeps enforcing them in its own admin ──

  /** Every role and permission scope of `userId` for THIS product (never another product's), read live. Cache per `staff.changed` / a short TTL. */
  getStaffScopes(input: unknown) {
    return this.guarded(async () => productStaff(this.env, this.clientId, parse(idInput, input).userId));
  }

  /** `permission` must be one of this product's (`unibooks.admin`, `unibooks.staff`, ...). With `regionCode` / `schoolId`: allowed there? */
  checkStaff(input: unknown) {
    return this.guarded(async () => checkProductStaff(this.env, this.clientId, parse(checkStaffInput, input)));
  }

  /** Every RPC method runs here: one database client for the call (src/db/index.ts), errors turned into a Result. */
  private call<T>(fn: () => Promise<T>): Promise<Result<T>> {
    return withDb(this.ctx, () => toResult(fn));
  }

  /** Every call runs for an active product only (a deactivated client is refused at once), and turns AppError into a Result. */
  private run<T>(fn: (client: ClientRow) => Promise<T>): Promise<Result<T>> {
    return this.call(() => {
      if (!clientActive(this.env, this.clientId)) throw new AppError('common.errForbidden');
      return fn({ id: this.clientId, consent_document: this.clientId });
    });
  }

  /**
   * `run` for a method whose first read carries the product's row (`readWithClient`, which refuses when there is none): the guard then
   * costs no statement of its own. Only for methods that change nothing before that read (`exchangeCode` spends its code first: a product
   * without a row, which no deployment has, loses that code).
   */
  private guarded<T>(fn: () => Promise<T>): Promise<Result<T>> {
    return this.call(() => {
      if (!clientActive(this.env, this.clientId)) throw new AppError('common.errForbidden');
      return fn();
    });
  }

  /** What a product needs after any successful sign-in: the profile, the evidence, whether it is a first visit, and missing terms. `writes`: the sign-in's own. */
  private async productResult(row: UserRow, amr: Amr, writes: Statement[]): Promise<ExchangeResult> {
    const at = now();
    const visit = await recordProductVisit(this.env, {
      userId: row.id,
      clientId: this.clientId,
      consentDocument: this.clientId,
      at,
      writes,
    });
    return { user: toAuthUser(row), ctx: { authTime: at, amr: [amr] }, ...visit };
  }

  private audiences(): Record<Provider, string[]> {
    return clientAudiences(this.env, this.clientId);
  }

  /**
   * Native apps: the product backend forwards the Google or Apple ID token the app got from the platform SDK. Verified against
   * this product's own audiences. A 409 mismatch carries `extra.rebindToken` for `rebind`.
   */
  signInWithIdToken(input: unknown): Promise<Result<ExchangeResult>> {
    return this.guarded(async () => {
      const i = parse(idTokenInput, input);
      const pending: Statement[] = [];
      const audiences = this.audiences()[i.provider];
      const { user } = await idTokenSignIn(this.env, {
        provider: i.provider,
        credential: i.credential,
        nonce: i.nonce,
        name: i.name,
        givenName: i.givenName,
        familyName: i.familyName,
        audiences,
        ip: i.clientIp,
        clientId: this.clientId,
        pending,
        ...(i.locale ? { locale: pickMailLang(i.locale) } : {}),
      });
      return this.productResult(user, i.provider, pending);
    });
  }

  /** Move a Google/Apple binding after a mismatch, proven with one of the account's existing sign-in methods. */
  rebind(input: unknown): Promise<Result<ExchangeResult>> {
    return this.run(async () => {
      const i = parse(rebindInput, input);
      const pending: Statement[] = [];
      const user = await rebind(this.env, {
        rebindToken: i.rebindToken,
        proof: i.proof,
        audiences: this.audiences(),
        ip: i.clientIp,
        clientId: this.clientId,
        pending,
      });
      return this.productResult(user, i.proof.type === 'password' ? 'pwd' : i.proof.type, pending);
    });
  }

  /** Native sign-up. Always the same answer, whether or not the address already has an account (a mail is sent either way). */
  register(input: unknown): Promise<Result<{ status: 'pending' }>> {
    return this.run(async () => {
      const i = parse(registerInput, input);
      await register(this.env, { ...i, ip: i.clientIp });
      return { status: 'pending' as const };
    });
  }

  requestPasswordReset(input: unknown): Promise<Result<{ status: 'pending'; schoolPassword?: true }>> {
    return this.run(async () => {
      const i = parse(forgotInput, input);
      const school = await requestPasswordReset(this.env, { ...i, ip: i.clientIp });
      return { status: 'pending' as const, ...school };
    });
  }

  /** A signed-in person changes their password inside a product (the product checked its own session is recent). */
  changePassword(input: unknown): Promise<Result<{ status: 'changed' }>> {
    return this.run(async () => {
      const i = parse(changePasswordInput, input);
      await changePasswordForProduct(this.env, i.userId, {
        currentPassword: i.currentPassword,
        newPassword: i.newPassword,
        locale: i.locale,
      });
      return { status: 'changed' as const };
    });
  }

  /**
   * The person picked a language inside the product: stored on the account (`zh-TW`, `zh-HK` or `en`) so the other product and the
   * hosted pages and mails use it. Answers the new `profileVersion` (users.updated_at); the other product sees the locale at its next
   * `getStanding` / `checkSession` (`user.locale`). No event. Unknown or deleted user: `common.errNotFound`; other locale: `common.errValidation`.
   */
  setLocale(input: unknown): Promise<Result<SetLocaleResult>> {
    return this.run(async () => {
      const i = parse(setLocaleInput, input);
      return (await setLocaleForProduct(this.env, this.clientId, i.userId, i.locale)) as SetLocaleResult;
    });
  }

  /**
   * The person typed their first username inside the product: stored only while the account has none (changing it stays in the
   * account centre, with its cooldown). Answers `{username, profileVersion}`. Shape `[a-z0-9_]{3,20}` (a leading `@` and case are
   * normalised): else `common.errValidation`; reserved `users.errUsernameReserved`; taken `users.errUsernameTaken`; already has one
   * `common.errConflict`; unknown or deleted user `common.errNotFound`. Audit `account.username_changed` as the calling product.
   */
  setInitialUsername(input: unknown): Promise<Result<{ username: string; profileVersion: number }>> {
    return this.run(async () => {
      const i = parse(setInitialUsernameInput, input);
      return await setInitialUsernameForProduct(this.env, this.clientId, i.userId, i.username);
    });
  }

  /** Web and native SSO: redeem the one-time code the browser brought back from /account/authorize. */
  exchangeCode(input: unknown): Promise<Result<ExchangeResult>> {
    return this.guarded(async () => exchangeCode(this.env, this.clientId, parse(exchangeInput, input)));
  }

  /**
   * Everything a product mirrors about a person, filtered for THIS product, in one round trip (docs/11 §5): account status with the
   * public restriction, this product's staff roles (`dormant` without a passkey), terms accepted/current, school state without
   * campus address or student number, `tokenVersion` and the `version` to apply by. Call at refresh-token rotation and when the
   * mirror is old; `status` carries not_found / deleted / locked instead of an error.
   */
  getStanding(input: unknown): Promise<Result<StandingResult>> {
    return this.call(async () => {
      const { userId } = parse(idInput, input);
      // The product guard (`run`) would cost a round trip of its own: its `clients` read rides in this batch instead.
      // `recipients: true` rides along too, so backfilling `user_products` costs zero extra reads and zero steady-state writes.
      const raw = await readStandingRaw(this.env, userId, { clientId: this.clientId, recipients: true });
      if (!raw.client || !clientActive(this.env, this.clientId)) throw new AppError('common.errForbidden');
      const result = standingResultFor(raw, this.clientId, raw.client.consent_document);
      if (result.status === 'ok' && !raw.products.includes(this.clientId)) {
        await ensureProduct(this.env, userId, this.clientId, raw.at).catch(() => undefined);
      }
      return result;
    });
  }

  /** Call at refresh-token rotation: ban/locked/deleted status, token version, outdated terms, fresh profile mirror. (Superseded by `getStanding`.) */
  checkSession(input: unknown): Promise<Result<SessionCheck>> {
    return this.guarded(async () => checkSession(this.env, parse(idInput, input).userId, this.clientId, this.clientId));
  }

  /** Public display data of other people (no e-mail). Unknown, deleted and locked accounts are simply absent. */
  getProfiles(input: unknown): Promise<Result<Record<string, PublicProfile>>> {
    return this.guarded(async () => {
      const { userIds } = parse(profilesInput, input);
      const out: Record<string, PublicProfile> = {};
      const { rows } = await readWithClient(this.env, this.clientId, visibleProfileStatements(this.env, userIds));
      for (const r of rows.flat()) {
        out[r.id] = { displayName: r.display_name, username: r.username, avatarUrl: shownAvatar(r) };
      }
      return out;
    });
  }

  /** The documents this product needs accepted, with their current versions (what to show before calling acceptConsents). */
  getTerms(): Promise<Result<{ documents: { document: ConsentDocument; version: string }[] }>> {
    return this.guarded(async () => {
      const { client, rows } = await readWithClient(this.env, this.clientId, [termsStatement(this.env)]);
      return { documents: this.requiredDocuments(client).map((document) => ({ document, version: versionIn(rows[0], document) })) };
    });
  }

  /**
   * The person accepted these documents inside the product's own screen. Only the account terms and this product's own
   * document can be accepted here, and only at their current version (an outdated one is a conflict: the text changed).
   * Answers what is still missing.
   */
  acceptConsents(input: unknown): Promise<Result<{ missing: ConsentDocument[]; standing: Standing }>> {
    return this.guarded(async () => {
      const i = parse(consentsInput, input);
      const { client, rows } = await readWithClient(this.env, this.clientId, [
        visibleStatement(this.env, i.userId),
        termsStatement(this.env),
      ]);
      const [visible, terms] = rows;
      const allowed = this.requiredDocuments(client);
      if (i.documents.some((d) => !allowed.includes(d.document))) throw new AppError('common.errForbidden');
      if (visible.length === 0) throw new AppError('common.errNotFound');
      await acceptConsents(this.env, i.userId, i.documents, terms);
      // After the insert: it moved the standing's version on.
      const raw = await readStandingRaw(this.env, i.userId);
      return { missing: missingTerms(raw, allowed[1]), standing: standingFor(raw, this.clientId, allowed[1]) };
    });
  }

  /** Write-through (docs/11 S9): the answer to an action that changed the person's standing carries the new standing, so the product need not wait for the event. */
  private async withStanding<T extends object>(
    client: ClientRow,
    userId: string,
    data: T,
    known?: StandingRaw,
  ): Promise<T & { standing: Standing }> {
    const standing = known
      ? standingFor(known, this.clientId, client.consent_document)
      : await readStanding(this.env, userId, this.clientId, client.consent_document);
    return { ...data, standing };
  }

  private requiredDocuments(client: ClientRow): [ConsentDocument, ConsentDocument] {
    return ['cycleuni', client.consent_document];
  }

  /** The shared school registry. With `since` (a version from an earlier answer) only what changed, inactive schools included. */
  listSchools(input: unknown) {
    return this.run(() => listSchools(this.env, parse(schoolsInput, input ?? {})));
  }

  getSchool(input: unknown) {
    return this.run(async () => (await getSchool(this.env, parse(schoolIdInput, input).id)) ?? null);
  }

  /** The school an address belongs to by its mailbox domain (parent domains count), or null. */
  matchSchoolByEmail(input: unknown) {
    return this.run(async () => matchSchoolByEmail(this.env, parse(emailInput, input).email));
  }

  /**
   * A roster invite: creates (or extends) a pending account for the address, claimed when its owner proves the mailbox.
   * `locale` is the invite source's language (the course's or the inviter's) when the product knows it; it is provisional
   * until the account is claimed, and a claimed account's own locale is never overwritten by an invite.
   */
  createInvite(input: unknown) {
    return this.run(async () => {
      const i = parse(inviteInput, input);
      return createInvite(this.env, {
        email: i.email,
        displayName: i.displayName,
        expiresAt: i.expiresAt,
        locale: i.locale,
        clientId: this.clientId,
      });
    });
  }

  /** `createInvite` for up to 200 people in one call: one answer per entry, in the order given (an address named twice: the same one). */
  createInvites(input: unknown): Promise<Result<InviteResult[]>> {
    return this.run(async () => createInvites(this.env, { ...parse(invitesInput, input), clientId: this.clientId }));
  }

  /**
   * Extend up to 500 of this product's pending invites (never shortened, capped at 180 days) and learn which ids were
   * claimed meanwhile. A date not in the future extends nothing, so a product can ask who has activated before it deletes.
   */
  extendInvites(input: unknown) {
    return this.run(async () => extendInvites(this.env, this.clientId, parse(extendInvitesInput, input)));
  }

  /**
   * The account and its linked identities (provider, email, createdAt), for the product's "how I sign in" page. Unknown or deleted:
   * `common.errNotFound`; locked: `auth.errAccountDisabled`.
   */
  getAuthState(input: unknown) {
    return this.run(async () => authStateForProduct(this.env, parse(idInput, input).userId));
  }

  /**
   * Prove again inside the product before a sensitive action: the password (counts toward the sign-in lockout), a Google / Apple
   * ID token of an identity already linked to the account, verified against this product's audiences, or one of the account's
   * passkeys (options from `passkeyLoginOptions`). Wrong password or another account's token: `auth.errInvalidCredentials`; bad
   * token: `auth.errIdTokenInvalid`; another account's passkey: `auth.errPasskeyFailed`; an account that requires a passkey
   * proving with anything else: `auth.errSecondFactorRequired`; a sanction in force: `auth.errAccountRestricted`. Never links or
   * creates anything, and UniAuth's own sessions keep their auth_time: the product records the new time on its own session.
   */
  reauthProof(input: unknown) {
    return this.run(async () => {
      const i = parse(reauthProofInput, input);
      const proof = i.proof.type === 'passkey' ? { ...i.proof, response: asAuthentication(i.proof.response) } : i.proof;
      return reauthForProduct(this.env, i.userId, proof, this.audiences(), {
        clientId: this.clientId,
      });
    });
  }

  /** Schools whose school sign-in is on: the products' "sign in with your school" buttons. */
  listSsoSchools() {
    return this.guarded(async () => {
      const { rows } = await readWithClient(this.env, this.clientId, [ssoSchoolsStatement(this.env)]);
      return rows[0].filter((s) => s.way === 'redirect').map((s) => ({ id: s.id, buttonLabel: s.button_label }));
    });
  }

  /** A product reports that it moved its data for an `account.merged` event (or could not). Idempotent. */
  ackMerge(input: unknown) {
    return this.run(async () => ackMerge(this.env, this.clientId, parse(ackInput, input)));
  }

  resolveUsername(input: unknown): Promise<Result<{ userId: string } | null>> {
    return this.run(async () => {
      const { username } = parse(usernameInput, input);
      const id = await visibleIdByUsername(this.env, username.trim().replace(/^@/, '').toLowerCase());
      return id === null ? null : { userId: id };
    });
  }
}

export class UniBooksClient extends ClientRpc {
  readonly clientId = 'unibooks';
}

export class UniCouClient extends ClientRpc {
  readonly clientId = 'unicou';
}

export type { AuthUser };
