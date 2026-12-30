/**
 * A school's administrators and the invitations to become one (docs/07-admin-roles.md). The routes decide who may ask; here every
 * statement names the school. A school's own people can never leave it without an owner: the school's row is locked first and the
 * condition is part of the write, so two requests at once cannot both pass it.
 */
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import { createDb, firstRow, isUnique, outer, rawStatement, runBatch, schools, staffInvites, staffRoles, users, writtenRows } from '../db';
import type { Env } from '../env';
import { staffLimits, staffSignInEnforced } from '../lib/environment';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { DAY, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { resolveMailLang, resolveUnclaimedMailLang } from '../mail/locales';
import type { MailLang, MailMessage } from '../mail/types';
import { audit } from './audit';
import { maskEmail } from './idsignin';
import { mailCap, windowCap } from './limits';
import { requireRecent } from './profile';
import { schoolDisplayName } from './school-verification';
import { schoolIn, schoolsStatement, toPublicSchool, toRecord } from './schools';
import type { AuthSession } from './sessions';
import {
  auditGrant,
  endPasswordSessionsStatement,
  grantRole,
  hasStrongMethod,
  publishStaffEvents,
  staffEvents,
  strongSignIn,
} from './staff';

export const SCHOOL_ROLES = ['school_owner', 'school_it', 'school_academic'] as const;
export const schoolRole = z.enum(SCHOOL_ROLES);
export type SchoolRole = z.infer<typeof schoolRole>;

export const STAFF_INVITE_TTL = 7 * DAY;
export const MAX_OPEN_INVITES = 20;
export const INVITE_MAILS_PER_DAY = 30;

const db = (env: Env) => createDb(env.UNIAUTH_DB);
const schoolGrants = and(eq(staffRoles.scopeType, 'school'), inArray(staffRoles.role, [...SCHOOL_ROLES]));
const notFound = () => new AppError('common.errNotFound');

/** The first statement of a write that depends on the school's other rows: such writes wait for each other. */
const lockSchool = (env: Env, schoolId: string) =>
  db(env).select({ id: schools.id }).from(schools).where(eq(schools.id, schoolId)).for('no key update');

/**
 * Whether the grant may go (or stop being an owner's): it is not an owner's, the caller is `exempt` (a platform-wide grant), or
 * another owner with a live account stays.
 */
const mayLose = (schoolId: string, grantId: string, exempt: SQL): SQL =>
  sql`(${staffRoles.role} <> 'school_owner' OR ${exempt} OR EXISTS (
    SELECT 1 FROM staff_roles o JOIN users ou ON ou.id = o.user_id
    WHERE o.role = 'school_owner' AND o.scope_type = 'school' AND o.scope_value = ${schoolId} AND o.id <> ${grantId}
      AND ou.is_active = 1 AND ou.deleted_at IS NULL))`;
const EXEMPT = sql`TRUE`;
const NOT_EXEMPT = sql`FALSE`;

/**
 * Whether the person who sent an invitation could still send it. Else an owner about to be removed could leave one behind for an
 * address of their own. Literal names: it is used in statements that rename the columns.
 */
const INVITER_MAY = sql`EXISTS (SELECT 1 FROM users iu WHERE iu.id = staff_invites.invited_by AND iu.is_active = 1 AND iu.deleted_at IS NULL
    AND (iu.is_platform_admin = 1 OR EXISTS (SELECT 1 FROM staff_roles ir WHERE ir.user_id = iu.id AND ir.role = 'school_owner'
      AND ir.scope_type = 'school' AND ir.scope_value = staff_invites.school_id)))`;

// ── the list ──

const invitationColumns = {
  id: staffInvites.id,
  email: staffInvites.email,
  role: staffInvites.role,
  created_at: staffInvites.createdAt,
  expires_at: staffInvites.expiresAt,
};
type InvitationRow = { id: string; email: string; role: string; created_at: number; expires_at: number };
/** `expired`: the link does not work any more, by time or because the inviter lost the right; sending again makes it work. */
const toInvitation = (r: InvitationRow, inviterMay = true) => ({
  id: r.id,
  email: r.email,
  role: r.role,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  expired: r.expires_at <= now() || !inviterMay,
});

export async function listSchoolStaff(env: Env, schoolId: string) {
  // One statement, whatever the number of rows.
  const [school, staff, invitations] = await runBatch(db(env), [
    db(env).select({ id: schools.id }).from(schools).where(eq(schools.id, schoolId)),
    db(env)
      .select({
        id: staffRoles.id,
        user_id: staffRoles.userId,
        role: staffRoles.role,
        created_at: staffRoles.createdAt,
        name: users.displayName,
        email: users.email,
        strong: hasStrongMethod(outer(users.id)),
      })
      .from(staffRoles)
      .innerJoin(users, eq(users.id, staffRoles.userId))
      .where(and(schoolGrants, eq(staffRoles.scopeValue, schoolId), isNull(users.deletedAt)))
      .orderBy(asc(staffRoles.createdAt), asc(staffRoles.id)),
    db(env)
      .select({ ...invitationColumns, inviter_may: sql<boolean>`${INVITER_MAY}` })
      .from(staffInvites)
      .where(and(eq(staffInvites.schoolId, schoolId), isNull(staffInvites.acceptedAt)))
      .orderBy(asc(staffInvites.createdAt), asc(staffInvites.id)),
  ]);
  if (school.length === 0) throw notFound();
  const enforced = staffSignInEnforced(env);
  return {
    staff: staff.map((r) => ({
      id: r.id,
      userId: r.user_id,
      name: r.name,
      email: r.email,
      role: r.role,
      createdAt: r.created_at,
      dormant: enforced && r.strong !== 1,
    })),
    invitations: invitations.map((r) => toInvitation(r, r.inviter_may)),
  };
}

// ── inviting ──

/** Invitations of the school that still wait for an answer, apart from those `except` describes. */
const openCount = (schoolId: string, at: number, except: SQL) =>
  sql`(SELECT COUNT(*) FROM staff_invites o WHERE o.school_id = ${schoolId} AND o.accepted_at IS NULL AND o.expires_at > ${at}::bigint AND NOT (${except}))`;

export const inviteCapKey = (schoolId: string) => `staffinvite:${schoolId}:${Math.floor(now() / DAY)}`;

/** Both caps are counted for any address alike, so they reveal nothing. */
async function inviteCaps(env: Env, schoolId: string, email: string): Promise<void> {
  // The day is part of the key: `windowCap` starts its time anew with every count, so a school that invites daily would never be free.
  await windowCap(env, inviteCapKey(schoolId), INVITE_MAILS_PER_DAY, DAY / 1000);
  await mailCap(env, email);
}

/** What a mail about the school needs: its name, the sender's language, and the language of the address's account if it has one. */
async function mailFacts(env: Env, schoolId: string, actorId: string, email: string) {
  const [school, actor, account] = await runBatch(db(env), [
    schoolsStatement(env, eq(schools.id, schoolId)),
    db(env).select({ locale: users.locale }).from(users).where(eq(users.id, actorId)),
    db(env)
      .select({ id: users.id, locale: users.locale, is_active: users.isActive, verified_at: users.emailVerifiedAt })
      .from(users)
      .where(and(eq(users.email, email), isNull(users.deletedAt))),
  ]);
  const record = schoolIn(school);
  if (!record) throw notFound();
  return { school: record, actorLocale: actor[0]?.locale, account: account[0] };
}
type MailFacts = Awaited<ReturnType<typeof mailFacts>>;

/** The recipient's own language; for an address without a confirmed account, the inviter's. */
function mailLang(facts: MailFacts, acceptLanguage: string | undefined): MailLang {
  const hint = { locale: facts.actorLocale, acceptLanguage };
  const { account } = facts;
  return account?.verified_at ? resolveMailLang(hint, account.locale) : resolveUnclaimedMailLang(hint, account?.locale);
}

async function sendStaffMail(
  env: Env,
  facts: MailFacts,
  mail: Pick<Extract<MailMessage, { type: 'school_staff' }>, 'kind' | 'to' | 'path'>,
  acceptLanguage: string | undefined,
): Promise<void> {
  const lang = mailLang(facts, acceptLanguage);
  await env.UNIAUTH_MAIL_QUEUE.send({ type: 'school_staff', name: '', lang, schoolName: schoolDisplayName(facts.school, lang), ...mail });
}

async function newLink() {
  const token = randomToken();
  return { token, hash: await sha256Hex(token) };
}
const invitePath = (id: string, token: string) => `/account/school-invite?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`;

const auditInvite = (env: Env, actorId: string, action: string, schoolId: string, invite: { id: string; email: string; role: string }) =>
  audit(env, {
    actorId,
    actorKind: 'admin',
    action,
    targetId: invite.id,
    schoolId,
    detail: { role: invite.role, email: maskEmail(invite.email) },
  });

/**
 * `direct` (a platform-wide grant): an address that is the confirmed address of a live account gets the role at once. Otherwise the
 * answer is the same whatever the address is: the account is looked at for the mail's language only.
 */
export async function inviteSchoolStaff(
  env: Env,
  actorId: string,
  schoolId: string,
  input: { email: string; role: SchoolRole },
  opts: { direct: boolean; acceptLanguage?: string | undefined },
) {
  const email = normalizeEmail(input.email);
  const { role } = input;
  const facts = await mailFacts(env, schoolId, actorId, email);
  const { account } = facts;
  if (opts.direct && account?.is_active === 1 && account.verified_at !== null) {
    // An invitation still open for the same thing goes with the grant.
    const settled = db(env)
      .delete(staffInvites)
      .where(
        and(
          eq(staffInvites.email, email),
          eq(staffInvites.schoolId, schoolId),
          eq(staffInvites.role, role),
          isNull(staffInvites.acceptedAt),
        ),
      );
    const grant = await grantRole(env, actorId, { userId: account.id, role, scopeType: 'school', scopeValue: schoolId }, [settled]);
    try {
      await sendStaffMail(env, facts, { kind: 'added', to: email }, opts.acceptLanguage);
    } catch (e) {
      // The grant is made: a mail that cannot be queued must not undo it.
      console.error('school staff notice not queued', e instanceof Error ? e.message : 'unknown');
    }
    return { grant };
  }
  await inviteCaps(env, schoolId, email);
  const { token, hash } = await newLink();
  const at = now();
  const [, rows] = await runBatch(db(env), [
    lockSchool(env, schoolId),
    rawStatement(
      db(env),
      sql`INSERT INTO staff_invites (id, email, role, school_id, token_hash, invited_by, created_at, sent_at, expires_at)
          SELECT ${uuidv7(at)}, ${email}, ${role}, ${schoolId}, ${hash}, ${actorId}, ${at}::bigint, ${at}::bigint,
            ${at + STAFF_INVITE_TTL}::bigint
          WHERE ${openCount(schoolId, at, sql`o.email = ${email} AND o.role = ${role}`)} < ${MAX_OPEN_INVITES}
          ON CONFLICT (email, school_id, role) WHERE accepted_at IS NULL
          DO UPDATE SET token_hash = excluded.token_hash, invited_by = excluded.invited_by, sent_at = excluded.sent_at, expires_at = excluded.expires_at
          RETURNING id, email, role, created_at, expires_at`,
    ),
  ]);
  const row = (rows as InvitationRow[])[0];
  if (!row) throw new AppError('admin.errInviteLimit');
  await auditInvite(env, actorId, 'admin.school_staff_invited', schoolId, row);
  await sendStaffMail(env, facts, { kind: 'invite', to: email, path: invitePath(row.id, token) }, opts.acceptLanguage);
  return { invitation: toInvitation(row) };
}

const openInvite = (schoolId: string, inviteId: string) =>
  and(eq(staffInvites.id, inviteId), eq(staffInvites.schoolId, schoolId), isNull(staffInvites.acceptedAt));

export async function resendSchoolInvite(env: Env, actorId: string, schoolId: string, inviteId: string, acceptLanguage?: string) {
  const before = await db(env)
    .select({ email: staffInvites.email })
    .from(staffInvites)
    .where(openInvite(schoolId, inviteId))
    .then(firstRow);
  if (!before) throw notFound();
  const facts = await mailFacts(env, schoolId, actorId, before.email);
  await inviteCaps(env, schoolId, before.email);
  const { token, hash } = await newLink();
  const at = now();
  const [, rows] = await runBatch(db(env), [
    lockSchool(env, schoolId),
    db(env)
      .update(staffInvites)
      .set({ tokenHash: hash, invitedBy: actorId, sentAt: at, expiresAt: at + STAFF_INVITE_TTL })
      .where(and(openInvite(schoolId, inviteId), sql`${openCount(schoolId, at, sql`o.id = ${inviteId}`)} < ${MAX_OPEN_INVITES}`))
      .returning(invitationColumns),
  ]);
  const row = rows[0];
  // It was there a moment ago: the cap, or somebody withdrew it meanwhile.
  if (!row) {
    const still = await db(env)
      .select({ x: sql`1` })
      .from(staffInvites)
      .where(openInvite(schoolId, inviteId))
      .then(firstRow);
    throw still ? new AppError('admin.errInviteLimit') : notFound();
  }
  await auditInvite(env, actorId, 'admin.school_staff_invite_resent', schoolId, row);
  await sendStaffMail(env, facts, { kind: 'invite', to: row.email, path: invitePath(row.id, token) }, acceptLanguage);
  return toInvitation(row);
}

export async function withdrawSchoolInvite(env: Env, actorId: string, schoolId: string, inviteId: string): Promise<void> {
  const row = await db(env).delete(staffInvites).where(openInvite(schoolId, inviteId)).returning(invitationColumns).then(firstRow);
  if (!row) throw notFound();
  await auditInvite(env, actorId, 'admin.school_staff_invite_withdrawn', schoolId, row);
}

// ── the invited person ──

const INVALID = () => new AppError('admin.errInviteInvalid');
/** An invitation that can still be used, and only with its token. */
const usable = async (id: string, token: string) =>
  and(
    eq(staffInvites.id, id),
    eq(staffInvites.tokenHash, await sha256Hex(token)),
    isNull(staffInvites.acceptedAt),
    sql`${staffInvites.expiresAt} > ${now()}`,
    INVITER_MAY,
  );

export async function previewStaffInvite(env: Env, link: { id: string; token: string }) {
  const where = await usable(link.id, link.token);
  const [invites, school] = await runBatch(db(env), [
    db(env)
      .select({ email: staffInvites.email, role: staffInvites.role, expires_at: staffInvites.expiresAt })
      .from(staffInvites)
      .where(where),
    schoolsStatement(env, sql`${schools.id} IN (SELECT school_id FROM staff_invites WHERE id = ${link.id})`),
  ]);
  const invite = invites[0];
  const record = schoolIn(school);
  if (!invite || !record) throw INVALID();
  const { name, translations } = toPublicSchool(record);
  return { schoolName: { name, translations }, role: invite.role, email: maskEmail(invite.email), expiresAt: invite.expires_at };
}

/** The link alone is not enough: the session must be of the invited, confirmed address, and as strong as staff sign-ins must be. */
export async function acceptStaffInvite(env: Env, session: AuthSession, link: { id: string; token: string }) {
  const { userId } = session;
  const where = await usable(link.id, link.token);
  const [invites, accounts] = await runBatch(db(env), [
    db(env)
      .select({ email: staffInvites.email, role: staffInvites.role, school_id: staffInvites.schoolId })
      .from(staffInvites)
      .where(where),
    db(env).select({ email: users.email, verified_at: users.emailVerifiedAt }).from(users).where(eq(users.id, userId)),
  ]);
  const invite = invites[0];
  if (!invite) throw INVALID();
  const account = accounts[0];
  if (account?.email !== invite.email || account.verified_at === null) throw new AppError('admin.errInviteOtherAddress');
  if (staffSignInEnforced(env) && !strongSignIn(session.amr)) throw new AppError('auth.errSecondFactorRequired');
  const at = now();
  if (at - session.authTime > staffLimits(env).stepUp) throw new AppError('auth.errRecentSignInRequired');

  const grantId = uuidv7(at);
  const events = staffEvents(env, userId, invite.role, sql`EXISTS (SELECT 1 FROM staff_roles WHERE id = ${grantId})`);
  const [, claimed] = await runBatch(db(env), [
    // Waits for a deletion of the account that is under way.
    db(env).select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update'),
    // The claim and the grant are one statement: no grant without the claim, and only one claim.
    rawStatement(
      db(env),
      sql`WITH claim AS (
            UPDATE staff_invites SET accepted_at = ${at}::bigint, accepted_by = ${userId}
            WHERE ${where} AND EXISTS (SELECT 1 FROM users u WHERE u.id = ${userId} AND u.email = staff_invites.email
              AND u.email_verified_at IS NOT NULL AND u.is_active = 1 AND u.deleted_at IS NULL)
            RETURNING role, school_id, invited_by),
          granted AS (
            INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, granted_by, created_at)
            SELECT ${grantId}, ${userId}, role, 'school', school_id, invited_by, ${at}::bigint FROM claim
            ON CONFLICT DO NOTHING RETURNING id)
          SELECT (SELECT COUNT(*) FROM granted)::int AS granted FROM claim`,
    ),
    endPasswordSessionsStatement(env, userId, at, 'first_role'),
    ...events.flatMap((e) => e.intent.statements),
  ]);
  const claim = (claimed as { granted: number }[])[0];
  if (!claim) throw INVALID();
  const { role, school_id: schoolId } = invite;
  await audit(env, {
    actorId: userId,
    actorKind: 'user',
    action: 'admin.school_staff_invite_accepted',
    targetId: link.id,
    schoolId,
    detail: { role, email: maskEmail(invite.email) },
  });
  if (claim.granted > 0) {
    await auditGrant(env, {
      actorId: userId,
      actorKind: 'user',
      action: 'admin.staff_granted',
      userId,
      role,
      scopeType: 'school',
      scopeValue: schoolId,
    });
    await publishStaffEvents(env, events);
  }
  return { schoolId, role };
}

// ── removing, changing, giving up ──

/** A grant of one of the school's three jobs, or 404: any other row is not the school's to touch. */
async function findGrant(env: Env, grantId: string, where: SQL | undefined) {
  const row = await db(env)
    .select({ user_id: staffRoles.userId, role: staffRoles.role, school_id: staffRoles.scopeValue })
    .from(staffRoles)
    .where(and(eq(staffRoles.id, grantId), schoolGrants, where))
    .then(firstRow);
  if (!row) throw notFound();
  return row;
}

async function removeGrant(env: Env, actorId: string, actorKind: 'user' | 'admin', grantId: string, where: SQL | undefined, exempt: SQL) {
  const { user_id: userId, role, school_id: schoolId } = await findGrant(env, grantId, where);
  const events = staffEvents(env, userId, role, sql`NOT EXISTS (SELECT 1 FROM staff_roles WHERE id = ${grantId})`);
  const [, res] = await runBatch(db(env), [
    lockSchool(env, schoolId),
    db(env)
      .delete(staffRoles)
      .where(and(eq(staffRoles.id, grantId), eq(staffRoles.role, role), mayLose(schoolId, grantId, exempt))),
    ...events.flatMap((e) => e.intent.statements),
  ]);
  if (writtenRows(res) === 0) {
    // Gone meanwhile (404), given another role meanwhile, or the last owner.
    const left = await findGrant(env, grantId, where);
    throw new AppError(left.role === role ? 'admin.errLastSchoolOwner' : 'common.errConflict');
  }
  await auditGrant(env, {
    actorId,
    actorKind,
    action: 'admin.staff_revoked',
    userId,
    role,
    scopeType: 'school',
    scopeValue: schoolId,
  });
  await publishStaffEvents(env, events);
}

export const removeSchoolStaff = (env: Env, actorId: string, schoolId: string, grantId: string, global: boolean) =>
  removeGrant(env, actorId, 'admin', grantId, eq(staffRoles.scopeValue, schoolId), global ? EXEMPT : NOT_EXEMPT);

export async function changeSchoolRole(
  env: Env,
  actorId: string,
  schoolId: string,
  grantId: string,
  to: SchoolRole,
  global: boolean,
): Promise<void> {
  const here = eq(staffRoles.scopeValue, schoolId);
  const { user_id: userId, role: from } = await findGrant(env, grantId, here);
  if (from === to) throw new AppError('common.errConflict');
  const events = staffEvents(env, userId, [from, to], sql`EXISTS (SELECT 1 FROM staff_roles WHERE id = ${grantId} AND role = ${to})`);
  const holds = sql`EXISTS (SELECT 1 FROM staff_roles h WHERE h.user_id = ${userId} AND h.role = ${to} AND h.scope_type = 'school' AND h.scope_value = ${schoolId})`;
  let res: unknown;
  try {
    [, res] = await runBatch(db(env), [
      lockSchool(env, schoolId),
      // Out and in again under the same id, not an UPDATE: the standing version rises on delete and insert only (migration 0001).
      rawStatement(
        db(env),
        sql`WITH gone AS (
              DELETE FROM staff_roles WHERE staff_roles.id = ${grantId} AND staff_roles.role = ${from} AND NOT ${holds}
                AND ${mayLose(schoolId, grantId, global ? EXEMPT : NOT_EXEMPT)}
              RETURNING id, user_id, scope_type, scope_value, created_at)
            INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, granted_by, created_at)
            SELECT id, user_id, ${to}, scope_type, scope_value, ${actorId}, created_at FROM gone`,
      ),
      ...events.flatMap((e) => e.intent.statements),
    ]);
  } catch (e) {
    throw isUnique(e) ? new AppError('common.errConflict') : e;
  }
  if (writtenRows(res) === 0) {
    const rows = await db(env)
      .select({ id: staffRoles.id, role: staffRoles.role })
      .from(staffRoles)
      .where(and(schoolGrants, here, or(eq(staffRoles.id, grantId), and(eq(staffRoles.userId, userId), eq(staffRoles.role, to)))));
    const grant = rows.find((r) => r.id === grantId);
    if (!grant) throw notFound();
    const conflict = grant.role !== from || rows.some((r) => r.role === to);
    throw new AppError(conflict ? 'common.errConflict' : 'admin.errLastSchoolOwner');
  }
  const grant = { actorId, userId, scopeType: 'school' as const, scopeValue: schoolId };
  await auditGrant(env, { ...grant, action: 'admin.staff_revoked', role: from });
  await auditGrant(env, { ...grant, action: 'admin.staff_granted', role: to });
  await publishStaffEvents(env, events);
}

/** One's own school roles, with the schools' names. */
export async function listOwnSchoolRoles(env: Env, userId: string) {
  const mine = and(eq(staffRoles.userId, userId), schoolGrants);
  const [grants, named] = await runBatch(db(env), [
    db(env)
      .select({ id: staffRoles.id, role: staffRoles.role, created_at: staffRoles.createdAt, school_id: staffRoles.scopeValue })
      .from(staffRoles)
      .where(mine)
      .orderBy(asc(staffRoles.createdAt), asc(staffRoles.id)),
    schoolsStatement(env, inArray(schools.id, db(env).select({ id: staffRoles.scopeValue }).from(staffRoles).where(mine))),
  ]);
  const byId = new Map(named.map((r) => [r.id, toPublicSchool(toRecord(r))]));
  return grants.flatMap((g) => {
    const school = byId.get(g.school_id);
    return school ? [{ id: g.id, role: g.role, createdAt: g.created_at, school }] : [];
  });
}

/** Any job may give up its own role, under the same last-owner rule (a platform administrator is not bound by it). */
export async function giveUpSchoolRole(env: Env, session: AuthSession, grantId: string): Promise<void> {
  requireRecent(session);
  const { userId } = session;
  const platform = sql`EXISTS (SELECT 1 FROM users pa WHERE pa.id = ${userId} AND pa.is_platform_admin = 1)`;
  await removeGrant(env, userId, 'user', grantId, eq(staffRoles.userId, userId), platform);
}
