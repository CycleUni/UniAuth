/**
 * Drizzle schema mirroring src/db/migrations (Postgres, docs/01-schema.md). The migrations are hand-written SQL and stay the source of
 * truth for CHECKs, partial-index predicates and the standing_version triggers; test/schema.test.ts fails if a column or an index drifts
 * from them.
 *
 * Conventions: times are epoch milliseconds in BIGINT (read as numbers), and 0/1 flags stay INTEGER numbers (no boolean mode).
 */
import { sql } from 'drizzle-orm';
import { type AnyPgColumn, bigint, foreignKey, index, integer, pgTable, primaryKey, text, unique, uniqueIndex } from 'drizzle-orm/pg-core';

/** Epoch milliseconds (BIGINT read back as a JS number; every value is far below 2^53). */
const ms = (name: string) => bigint(name, { mode: 'number' });

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    emailVerifiedAt: ms('email_verified_at'),
    passwordHash: text('password_hash'),
    username: text('username'),
    usernameChangedAt: ms('username_changed_at'),
    displayName: text('display_name').notNull(),
    givenName: text('given_name'),
    familyName: text('family_name'),
    avatarUrl: text('avatar_url'),
    /** Who sees the picture: 0 = the person alone, 1 = everyone, 2 = friends (lib/avatar.ts names them). */
    showAvatar: integer('show_avatar').notNull().default(1),
    isActive: integer('is_active').notNull().default(1),
    lockReason: text('lock_reason'),
    passkeyRequired: integer('passkey_required').notNull().default(0),
    isPlatformAdmin: integer('is_platform_admin').notNull().default(0),
    tokenVersion: integer('token_version').notNull().default(0),
    activatedAt: ms('activated_at'),
    inviteExpiresAt: ms('invite_expires_at'),
    lastLoginAt: ms('last_login_at'),
    createdAt: ms('created_at').notNull(),
    updatedAt: ms('updated_at').notNull(),
    deletedAt: ms('deleted_at'),
    locale: text('locale', { enum: ['zh-TW', 'zh-HK', 'en'] })
      .notNull()
      .default('zh-TW'),
    schoolPromptedAt: ms('school_prompted_at'),
    standingVersion: integer('standing_version').notNull().default(0),
  },
  (t) => [
    index('ix_users_created').on(t.createdAt, t.id),
    index('ix_users_unconfirmed')
      .on(t.createdAt)
      .where(sql`activated_at IS NULL AND invite_expires_at IS NULL AND email_verified_at IS NULL AND deleted_at IS NULL`),
    index('ix_users_invite_expiry')
      .on(t.inviteExpiresAt)
      .where(sql`activated_at IS NULL`),
    uniqueIndex('ux_users_username')
      .on(t.username)
      .where(sql`username IS NOT NULL AND deleted_at IS NULL`),
    uniqueIndex('ux_users_email')
      .on(t.email)
      .where(sql`deleted_at IS NULL`),
    index('ix_users_platform_admin')
      .on(t.id)
      .where(sql`is_platform_admin = 1`),
  ],
);

export const userIdentities = pgTable(
  'user_identities',
  {
    provider: text('provider', { enum: ['google', 'apple', 'sso'] }).notNull(),
    subject: text('subject').notNull(),
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    schoolId: text('school_id').references((): AnyPgColumn => schools.id),
    email: text('email'),
    emailVerified: integer('email_verified').notNull().default(0),
    createdAt: ms('created_at').notNull(),
    lastUsedAt: ms('last_used_at'),
    /** A school identity: the account name last checked at the school by password. */
    schoolAccount: text('school_account'),
  },
  (t) => [primaryKey({ columns: [t.provider, t.subject] }), uniqueIndex('ux_identity_user_provider').on(t.userId, t.provider)],
);

export const passkeys = pgTable(
  'passkeys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(),
    counter: ms('counter').notNull().default(0),
    transports: text('transports'),
    deviceType: text('device_type').notNull(),
    backedUp: integer('backed_up').notNull().default(0),
    aaguid: text('aaguid'),
    name: text('name').notNull(),
    rpId: text('rp_id').notNull(),
    createdAt: ms('created_at').notNull(),
    lastUsedAt: ms('last_used_at'),
  },
  (t) => [index('ix_passkeys_user').on(t.userId)],
);

export const userConsents = pgTable(
  'user_consents',
  {
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    document: text('document', { enum: ['cycleuni', 'unibooks', 'unicou'] }).notNull(),
    version: text('version').notNull(),
    acceptedAt: ms('accepted_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.document, t.version] }), index('ix_consents_version').on(t.document, t.version)],
);

export const clients = pgTable('clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  consentDocument: text('consent_document', { enum: ['unibooks', 'unicou'] }).notNull(),
  createdAt: ms('created_at').notNull(),
});

export const userProducts = pgTable(
  'user_products',
  {
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    clientId: text('client_id')
      .notNull()
      .references((): AnyPgColumn => clients.id),
    firstSeenAt: ms('first_seen_at').notNull(),
    lastSeenAt: ms('last_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId] })],
);

export const authSessions = pgTable(
  'auth_sessions',
  {
    sidHash: text('sid_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    authTime: ms('auth_time').notNull(),
    amr: text('amr').notNull().default('[]'),
    deviceLabel: text('device_label'),
    ipHash: text('ip_hash'),
    userAgent: text('user_agent'),
    createdAt: ms('created_at').notNull(),
    lastSeenAt: ms('last_seen_at').notNull(),
    expiresAt: ms('expires_at').notNull(),
    revokedAt: ms('revoked_at'),
    schoolId: text('school_id'),
    affiliation: text('affiliation'),
  },
  (t) => [index('ix_auth_sessions_user').on(t.userId), index('ix_auth_sessions_expires').on(t.expiresAt)],
);

export const regions = pgTable('regions', {
  code: text('code').primaryKey(),
  name: text('name').notNull(),
  translations: text('translations').notNull().default('{}'),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: integer('is_active').notNull().default(1),
});

export const cities = pgTable(
  'cities',
  {
    regionCode: text('region_code')
      .notNull()
      .references((): AnyPgColumn => regions.code),
    code: text('code').notNull(),
    name: text('name').notNull(),
    translations: text('translations').notNull().default('{}'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.regionCode, t.code] })],
);

export const schools = pgTable(
  'schools',
  {
    id: text('id').primaryKey(),
    regionCode: text('region_code')
      .notNull()
      .references((): AnyPgColumn => regions.code),
    code: text('code').notNull(),
    name: text('name').notNull(),
    translations: text('translations').notNull().default('{}'),
    emailDomain: text('email_domain').notNull(),
    emailDomains: text('email_domains').notNull().default('[]'),
    studentEmailDomain: text('student_email_domain').notNull().default(''),
    googleDomains: text('google_domains').notNull().default('[]'),
    cityCode: text('city_code'),
    isActive: integer('is_active').notNull().default(1),
    version: integer('version').notNull().default(1),
    createdAt: ms('created_at').notNull(),
    updatedAt: ms('updated_at').notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.regionCode, t.cityCode], foreignColumns: [cities.regionCode, cities.code] }),
    unique().on(t.regionCode, t.code),
    unique().on(t.emailDomain),
  ],
);

export const schoolDomains = pgTable('school_domains', {
  domain: text('domain').primaryKey(),
  schoolId: text('school_id')
    .notNull()
    .references((): AnyPgColumn => schools.id, { onDelete: 'cascade' }),
});

export const schoolSso = pgTable('school_sso', {
  schoolId: text('school_id')
    .primaryKey()
    .references((): AnyPgColumn => schools.id),
  enabled: integer('enabled').notNull().default(0),
  buttonLabel: text('button_label'),
  issuer: text('issuer'),
  authorizationEndpoint: text('authorization_endpoint').notNull(),
  tokenEndpoint: text('token_endpoint').notNull(),
  userinfoEndpoint: text('userinfo_endpoint'),
  jwksUri: text('jwks_uri'),
  clientId: text('client_id').notNull(),
  clientSecretSealed: text('client_secret_sealed'),
  scopes: text('scopes').notNull().default('openid email profile'),
  claimsJson: text('claims_json').notNull().default('{}'),
  emailDomainsJson: text('email_domains_json').notNull().default('[]'),
  updatedAt: ms('updated_at').notNull(),
  updatedBy: text('updated_by'),
  /** 'redirect' (the school's own sign-in page) or 'password' (our form, `passwordJson`). */
  way: text('way', { enum: ['redirect', 'password'] })
    .notNull()
    .default('redirect'),
  passwordJson: text('password_json'),
});

export const schoolSsoDrafts = pgTable('school_sso_drafts', {
  schoolId: text('school_id')
    .primaryKey()
    .references((): AnyPgColumn => schools.id),
  settingsJson: text('settings_json').notNull(),
  clientSecretSealed: text('client_secret_sealed'),
  version: ms('version').notNull(),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull(),
});

export const auditEvents = pgTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    at: ms('at').notNull(),
    actorId: text('actor_id'),
    actorKind: text('actor_kind', { enum: ['user', 'admin', 'system', 'client'] }).notNull(),
    clientId: text('client_id'),
    action: text('action').notNull(),
    targetId: text('target_id'),
    ipHash: text('ip_hash'),
    detailJson: text('detail_json'),
    schoolId: text('school_id'),
  },
  (t) => [
    index('ix_audit_at').on(t.at),
    index('ix_audit_target')
      .on(t.targetId, t.at)
      .where(sql`target_id IS NOT NULL`),
    index('ix_audit_actor').on(t.actorId, t.at),
    index('ix_audit_school')
      .on(t.schoolId, t.at)
      .where(sql`school_id IS NOT NULL`),
    index('ix_audit_login_failed')
      .on(t.at)
      .where(sql`action = 'auth.login_failed'`),
  ],
);

export const mailSent = pgTable(
  'mail_sent',
  {
    messageId: text('message_id').primaryKey(),
    sentAt: ms('sent_at').notNull(),
  },
  (t) => [index('ix_mail_sent_at').on(t.sentAt)],
);

export const platformSettings = pgTable('platform_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: ms('updated_at').notNull(),
  updatedBy: text('updated_by'),
});

export const mergeRequests = pgTable(
  'merge_requests',
  {
    id: text('id').primaryKey(),
    fromUserId: text('from_user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    toUserId: text('to_user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    status: text('status', { enum: ['pending', 'done', 'failed'] }).notNull(),
    products: text('products').notNull().default('[]'),
    reason: text('reason'),
    createdAt: ms('created_at').notNull(),
    updatedAt: ms('updated_at').notNull(),
  },
  (t) => [index('ix_merge_to').on(t.toUserId, t.status), index('ix_merge_from').on(t.fromUserId, t.status)],
);

export const termsVersions = pgTable(
  'terms_versions',
  {
    document: text('document', { enum: ['cycleuni', 'unibooks', 'unicou'] }).notNull(),
    version: text('version').notNull(),
    note: text('note'),
    publishedBy: text('published_by'),
    publishedAt: ms('published_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.document, t.version] })],
);

export const eventOutbox = pgTable(
  'event_outbox',
  {
    id: text('id').notNull(),
    product: text('product', { enum: ['unibooks', 'unicou'] }).notNull(),
    payload: text('payload').notNull(),
    attempts: integer('attempts').notNull().default(1),
    createdAt: ms('created_at').notNull(),
    /** Lease of a drain that took the row (epoch ms); null when nobody holds it. */
    claimedUntil: ms('claimed_until'),
  },
  (t) => [primaryKey({ columns: [t.id, t.product] })],
);

export const oneTimeTokens = pgTable(
  'one_time_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    purpose: text('purpose', { enum: ['verify_email', 'reset_password', 'email_change', 'activate_invite', 'school_email'] }).notNull(),
    tokenHash: text('token_hash').notNull(),
    payload: text('payload'),
    expiresAt: ms('expires_at').notNull(),
    consumedAt: ms('consumed_at'),
    createdAt: ms('created_at').notNull(),
  },
  (t) => [index('ix_ott_user_purpose').on(t.userId, t.purpose), index('ix_ott_expires').on(t.expiresAt), unique().on(t.tokenHash)],
);

export const userSchools = pgTable(
  'user_schools',
  {
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    regionCode: text('region_code')
      .notNull()
      .references((): AnyPgColumn => regions.code),
    schoolId: text('school_id')
      .notNull()
      .references((): AnyPgColumn => schools.id),
    createdAt: ms('created_at').notNull(),
    updatedAt: ms('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.regionCode] })],
);

export const schoolVerifications = pgTable(
  'school_verifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    regionCode: text('region_code')
      .notNull()
      .references((): AnyPgColumn => regions.code),
    schoolId: text('school_id')
      .notNull()
      .references((): AnyPgColumn => schools.id),
    eduEmail: text('edu_email'),
    method: text('method', { enum: ['email', 'google', 'staff', 'student_id'] }).notNull(),
    studentNumber: text('student_number'),
    isManual: integer('is_manual').notNull().default(0),
    verifiedAt: ms('verified_at').notNull(),
    lastReverifiedAt: ms('last_reverified_at'),
    expiresAt: ms('expires_at'),
    expiryRemindedFor: ms('expiry_reminded_for'),
    isActive: integer('is_active').notNull().default(1),
    revokedAt: ms('revoked_at'),
    revokedBy: text('revoked_by'),
    revokedReason: text('revoked_reason'),
    createdAt: ms('created_at').notNull(),
    updatedAt: ms('updated_at').notNull(),
  },
  (t) => [
    index('ix_school_verifications_expiry')
      .on(t.expiresAt)
      .where(sql`is_active = 1`),
    index('ix_school_verifications_school').on(t.schoolId),
    index('ix_sv_created').on(t.createdAt.desc(), t.id.desc()),
    unique().on(t.userId, t.regionCode),
    unique().on(t.eduEmail),
  ],
);

export const studentIdRequests = pgTable(
  'student_id_requests',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    regionCode: text('region_code')
      .notNull()
      .references((): AnyPgColumn => regions.code),
    schoolId: text('school_id')
      .notNull()
      .references((): AnyPgColumn => schools.id),
    studentNumber: text('student_number').notNull(),
    imageKey: text('image_key'),
    status: text('status', { enum: ['pending', 'approved', 'rejected', 'cancelled'] })
      .notNull()
      .default('pending'),
    rejectReason: text('reject_reason').notNull().default(''),
    reviewedBy: text('reviewed_by'),
    reviewedAt: ms('reviewed_at'),
    createdAt: ms('created_at').notNull(),
    updatedAt: ms('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('ux_student_id_one_approved')
      .on(t.schoolId, t.studentNumber)
      .where(sql`status = 'approved'`),
    uniqueIndex('ux_student_id_one_pending')
      .on(t.userId, t.regionCode)
      .where(sql`status = 'pending'`),
    index('ix_student_id_requests_user').on(t.userId),
    index('ix_student_id_requests_queue').on(t.regionCode, t.status, t.createdAt),
    index('ix_sir_school_student_no').on(t.schoolId, t.studentNumber),
    index('ix_sir_image')
      .on(t.id)
      .where(sql`image_key IS NOT NULL`),
    index('ix_sir_reviewed_by')
      .on(t.reviewedBy)
      .where(sql`reviewed_by IS NOT NULL`),
  ],
);

export const staffRoles = pgTable(
  'staff_roles',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    role: text('role').notNull(),
    scopeType: text('scope_type', { enum: ['global', 'region', 'school'] }).notNull(),
    scopeValue: text('scope_value').notNull().default(''),
    grantedBy: text('granted_by'),
    createdAt: ms('created_at').notNull(),
  },
  (t) => [index('ix_staff_roles_role').on(t.role), unique().on(t.userId, t.role, t.scopeType, t.scopeValue)],
);

export const staffInvites = pgTable(
  'staff_invites',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    role: text('role').notNull(),
    schoolId: text('school_id')
      .notNull()
      .references((): AnyPgColumn => schools.id),
    tokenHash: text('token_hash').notNull(),
    invitedBy: text('invited_by'),
    createdAt: ms('created_at').notNull(),
    sentAt: ms('sent_at').notNull(),
    expiresAt: ms('expires_at').notNull(),
    acceptedAt: ms('accepted_at'),
    acceptedBy: text('accepted_by'),
  },
  (t) => [
    uniqueIndex('ux_staff_invites_open')
      .on(t.email, t.schoolId, t.role)
      .where(sql`accepted_at IS NULL`),
    index('ix_staff_invites_school')
      .on(t.schoolId)
      .where(sql`accepted_at IS NULL`),
  ],
);

export const accountSanctions = pgTable(
  'account_sanctions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    kind: text('kind', { enum: ['security_lock', 'ban', 'suspension'] }).notNull(),
    reasonCode: text('reason_code').notNull(),
    publicNote: text('public_note'),
    internalNote: text('internal_note'),
    appealUrl: text('appeal_url'),
    startsAt: ms('starts_at').notNull(),
    expiresAt: ms('expires_at'),
    createdBy: text('created_by'),
    liftedAt: ms('lifted_at'),
    liftedBy: text('lifted_by'),
    liftReason: text('lift_reason'),
    createdAt: ms('created_at').notNull(),
    reviewedAt: ms('reviewed_at'),
  },
  (t) => [
    index('ix_sanctions_expiry')
      .on(t.expiresAt)
      .where(sql`lifted_at IS NULL AND expires_at IS NOT NULL`),
    index('ix_sanctions_user_active')
      .on(t.userId)
      .where(sql`lifted_at IS NULL`),
    index('ix_sanctions_user').on(t.userId),
  ],
);

export const allTables = {
  users,
  userIdentities,
  passkeys,
  userConsents,
  clients,
  userProducts,
  authSessions,
  regions,
  cities,
  schools,
  schoolDomains,
  schoolSso,
  schoolSsoDrafts,
  auditEvents,
  mailSent,
  platformSettings,
  mergeRequests,
  termsVersions,
  eventOutbox,
  oneTimeTokens,
  userSchools,
  schoolVerifications,
  studentIdRequests,
  staffRoles,
  staffInvites,
  accountSanctions,
};
