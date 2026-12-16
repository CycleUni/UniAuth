/**
 * Drizzle schema mirroring src/db/migrations (docs/01-schema.md). The migrations are hand-written SQL and stay the source of truth
 * for CHECKs, partial-index predicates and the standing_version triggers (0011); test/schema.test.ts fails if a column or an index
 * drifts from them. Same layout as UniCou's api/src/db/schema.ts.
 *
 * Conventions kept from the raw-SQL code: times are epoch milliseconds in plain integers, and 0/1 flags stay numbers (no boolean
 * mode), so every row read through drizzle has the same values the D1 binding returned before.
 */
import { sql } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    emailVerifiedAt: integer('email_verified_at'),
    passwordHash: text('password_hash'),
    username: text('username'),
    usernameChangedAt: integer('username_changed_at'),
    displayName: text('display_name').notNull(),
    givenName: text('given_name'),
    familyName: text('family_name'),
    avatarUrl: text('avatar_url'),
    isActive: integer('is_active').notNull().default(1),
    lockReason: text('lock_reason'),
    passkeyRequired: integer('passkey_required').notNull().default(0),
    isPlatformAdmin: integer('is_platform_admin').notNull().default(0),
    tokenVersion: integer('token_version').notNull().default(0),
    activatedAt: integer('activated_at'),
    inviteExpiresAt: integer('invite_expires_at'),
    lastLoginAt: integer('last_login_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
    locale: text('locale', { enum: ['zh-TW', 'zh-HK', 'en'] })
      .notNull()
      .default('zh-TW'),
    schoolPromptedAt: integer('school_prompted_at'),
    standingVersion: integer('standing_version').notNull().default(0),
  },
  (t) => [
    index('ix_users_invite_expiry')
      .on(t.inviteExpiresAt)
      .where(sql`activated_at IS NULL`),
    uniqueIndex('ux_users_username')
      .on(t.username)
      .where(sql`username IS NOT NULL AND deleted_at IS NULL`),
    uniqueIndex('ux_users_email')
      .on(t.email)
      .where(sql`deleted_at IS NULL`),
  ],
);

export const userIdentities = sqliteTable(
  'user_identities',
  {
    provider: text('provider', { enum: ['google', 'apple', 'sso'] }).notNull(),
    subject: text('subject').notNull(),
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    schoolId: text('school_id').references((): AnySQLiteColumn => schools.id),
    email: text('email'),
    emailVerified: integer('email_verified').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (t) => [primaryKey({ columns: [t.provider, t.subject] }), uniqueIndex('ux_identity_user_provider').on(t.userId, t.provider)],
);

export const passkeys = sqliteTable(
  'passkeys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports'),
    deviceType: text('device_type').notNull(),
    backedUp: integer('backed_up').notNull().default(0),
    aaguid: text('aaguid'),
    name: text('name').notNull(),
    rpId: text('rp_id').notNull(),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (t) => [index('ix_passkeys_user').on(t.userId)],
);

export const userConsents = sqliteTable(
  'user_consents',
  {
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    document: text('document', { enum: ['cycleuni', 'unibooks', 'unicou'] }).notNull(),
    version: text('version').notNull(),
    acceptedAt: integer('accepted_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.document, t.version] }), index('ix_consents_version').on(t.document, t.version)],
);

export const clients = sqliteTable('clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  redirectUris: text('redirect_uris').notNull().default('[]'),
  allowedOrigins: text('allowed_origins').notNull().default('[]'),
  googleAudiences: text('google_audiences').notNull().default('[]'),
  appleAudiences: text('apple_audiences').notNull().default('[]'),
  consentDocument: text('consent_document', { enum: ['unibooks', 'unicou'] }).notNull(),
  isActive: integer('is_active').notNull().default(1),
  createdAt: integer('created_at').notNull(),
});

export const userProducts = sqliteTable(
  'user_products',
  {
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    clientId: text('client_id')
      .notNull()
      .references((): AnySQLiteColumn => clients.id),
    firstSeenAt: integer('first_seen_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId] })],
);

export const authSessions = sqliteTable(
  'auth_sessions',
  {
    sidHash: text('sid_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    authTime: integer('auth_time').notNull(),
    amr: text('amr').notNull().default('[]'),
    deviceLabel: text('device_label'),
    ipHash: text('ip_hash'),
    userAgent: text('user_agent'),
    createdAt: integer('created_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    schoolId: text('school_id'),
    /** Always NULL since migration 0015 (docs/14 finding 3); the column stays only because rebuilding auth_sessions is not worth it. */
    studentNo: text('student_no'),
    affiliation: text('affiliation'),
  },
  (t) => [index('ix_auth_sessions_user').on(t.userId)],
);

export const regions = sqliteTable('regions', {
  code: text('code').primaryKey(),
  name: text('name').notNull(),
  translations: text('translations').notNull().default('{}'),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: integer('is_active').notNull().default(1),
});

export const cities = sqliteTable(
  'cities',
  {
    regionCode: text('region_code')
      .notNull()
      .references((): AnySQLiteColumn => regions.code),
    code: text('code').notNull(),
    name: text('name').notNull(),
    translations: text('translations').notNull().default('{}'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.regionCode, t.code] })],
);

export const schools = sqliteTable(
  'schools',
  {
    id: text('id').primaryKey(),
    regionCode: text('region_code')
      .notNull()
      .references((): AnySQLiteColumn => regions.code),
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
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.regionCode, t.cityCode], foreignColumns: [cities.regionCode, cities.code] }),
    unique().on(t.regionCode, t.code),
    unique().on(t.emailDomain),
  ],
);

export const schoolDomains = sqliteTable('school_domains', {
  domain: text('domain').primaryKey(),
  schoolId: text('school_id')
    .notNull()
    .references((): AnySQLiteColumn => schools.id, { onDelete: 'cascade' }),
});

export const schoolSso = sqliteTable('school_sso', {
  schoolId: text('school_id')
    .primaryKey()
    .references((): AnySQLiteColumn => schools.id),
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
  updatedAt: integer('updated_at').notNull(),
  updatedBy: text('updated_by'),
});

export const auditEvents = sqliteTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    at: integer('at').notNull(),
    actorId: text('actor_id'),
    actorKind: text('actor_kind', { enum: ['user', 'admin', 'system', 'client'] }).notNull(),
    clientId: text('client_id'),
    action: text('action').notNull(),
    targetId: text('target_id'),
    ipHash: text('ip_hash'),
    detailJson: text('detail_json'),
  },
  (t) => [index('ix_audit_at').on(t.at), index('ix_audit_target').on(t.targetId, t.at), index('ix_audit_actor').on(t.actorId, t.at)],
);

export const mailSent = sqliteTable('mail_sent', {
  messageId: text('message_id').primaryKey(),
  sentAt: integer('sent_at').notNull(),
});

export const platformSettings = sqliteTable('platform_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull(),
  updatedBy: text('updated_by'),
});

export const mergeRequests = sqliteTable(
  'merge_requests',
  {
    id: text('id').primaryKey(),
    fromUserId: text('from_user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    toUserId: text('to_user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    status: text('status', { enum: ['pending', 'done', 'failed'] }).notNull(),
    products: text('products').notNull().default('[]'),
    reason: text('reason'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('ix_merge_to').on(t.toUserId, t.status), index('ix_merge_from').on(t.fromUserId, t.status)],
);

export const termsVersions = sqliteTable(
  'terms_versions',
  {
    document: text('document', { enum: ['cycleuni', 'unibooks', 'unicou'] }).notNull(),
    version: text('version').notNull(),
    note: text('note'),
    publishedBy: text('published_by'),
    publishedAt: integer('published_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.document, t.version] })],
);

export const eventOutbox = sqliteTable(
  'event_outbox',
  {
    id: text('id').notNull(),
    product: text('product', { enum: ['unibooks', 'unicou'] }).notNull(),
    payload: text('payload').notNull(),
    attempts: integer('attempts').notNull().default(1),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.id, t.product] })],
);

export const oneTimeTokens = sqliteTable(
  'one_time_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    purpose: text('purpose', { enum: ['verify_email', 'reset_password', 'email_change', 'activate_invite', 'school_email'] }).notNull(),
    tokenHash: text('token_hash').notNull(),
    payload: text('payload'),
    expiresAt: integer('expires_at').notNull(),
    consumedAt: integer('consumed_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('ix_ott_user_purpose').on(t.userId, t.purpose), unique().on(t.tokenHash)],
);

export const userSchools = sqliteTable(
  'user_schools',
  {
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    regionCode: text('region_code')
      .notNull()
      .references((): AnySQLiteColumn => regions.code),
    schoolId: text('school_id')
      .notNull()
      .references((): AnySQLiteColumn => schools.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.regionCode] })],
);

export const schoolVerifications = sqliteTable(
  'school_verifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    regionCode: text('region_code')
      .notNull()
      .references((): AnySQLiteColumn => regions.code),
    schoolId: text('school_id')
      .notNull()
      .references((): AnySQLiteColumn => schools.id),
    eduEmail: text('edu_email'),
    method: text('method', { enum: ['email', 'google', 'staff', 'student_id'] }).notNull(),
    studentNumber: text('student_number'),
    isManual: integer('is_manual').notNull().default(0),
    verifiedAt: integer('verified_at').notNull(),
    lastReverifiedAt: integer('last_reverified_at'),
    expiresAt: integer('expires_at'),
    expiryRemindedFor: integer('expiry_reminded_for'),
    isActive: integer('is_active').notNull().default(1),
    revokedAt: integer('revoked_at'),
    revokedBy: text('revoked_by'),
    revokedReason: text('revoked_reason'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('ix_school_verifications_expiry')
      .on(t.expiresAt)
      .where(sql`is_active = 1`),
    index('ix_school_verifications_school').on(t.schoolId),
    unique().on(t.userId, t.regionCode),
    unique().on(t.eduEmail),
  ],
);

export const studentIdRequests = sqliteTable(
  'student_id_requests',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    regionCode: text('region_code')
      .notNull()
      .references((): AnySQLiteColumn => regions.code),
    schoolId: text('school_id')
      .notNull()
      .references((): AnySQLiteColumn => schools.id),
    studentNumber: text('student_number').notNull(),
    imageKey: text('image_key'),
    status: text('status', { enum: ['pending', 'approved', 'rejected', 'cancelled'] })
      .notNull()
      .default('pending'),
    rejectReason: text('reject_reason').notNull().default(''),
    reviewedBy: text('reviewed_by'),
    reviewedAt: integer('reviewed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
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
  ],
);

export const staffRoles = sqliteTable(
  'staff_roles',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    role: text('role').notNull(),
    scopeType: text('scope_type', { enum: ['global', 'region', 'school'] }).notNull(),
    scopeValue: text('scope_value').notNull().default(''),
    grantedBy: text('granted_by'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('ix_staff_roles_role').on(t.role), unique().on(t.userId, t.role, t.scopeType, t.scopeValue)],
);

export const accountSanctions = sqliteTable(
  'account_sanctions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references((): AnySQLiteColumn => users.id),
    kind: text('kind', { enum: ['security_lock', 'ban', 'suspension'] }).notNull(),
    reasonCode: text('reason_code').notNull(),
    publicNote: text('public_note'),
    internalNote: text('internal_note'),
    appealUrl: text('appeal_url'),
    startsAt: integer('starts_at').notNull(),
    expiresAt: integer('expires_at'),
    createdBy: text('created_by'),
    liftedAt: integer('lifted_at'),
    liftedBy: text('lifted_by'),
    liftReason: text('lift_reason'),
    createdAt: integer('created_at').notNull(),
    reviewedAt: integer('reviewed_at'),
  },
  (t) => [
    index('ix_sanctions_expiry')
      .on(t.expiresAt)
      .where(sql`lifted_at IS NULL AND expires_at IS NOT NULL`),
    index('ix_sanctions_user_active')
      .on(t.userId)
      .where(sql`lifted_at IS NULL`),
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
  accountSanctions,
};
