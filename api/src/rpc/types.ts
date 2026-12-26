/** Types shared with the products (docs/02-rpc-api.md §2.2). The products import these as types only. */
export interface AuthUser {
  id: string;
  email: string;
  emailVerified: boolean;
  username: string | null;
  displayName: string;
  givenName: string | null;
  familyName: string | null;
  /** For anyone to see; null unless the person shows it to everyone. */
  avatarUrl: string | null;
  /** The picture itself, only for those `avatarVisibility` names (the person always): a product that shows it to others checks that first. */
  picture: string | null;
  avatarVisibility: 'self' | 'friends' | 'everyone';
  locale: 'zh-TW' | 'zh-HK' | 'en';
  /** Bumped by password change / sign out everywhere; a product that sees a new value revokes its session family. */
  tokenVersion: number;
  /** users.updated_at: lets a product tell whether its mirror is stale. */
  profileVersion: number;
  hasPassword: boolean;
  passkeyRequired: boolean;
}

export type Amr = 'pwd' | 'google' | 'apple' | 'sso' | 'passkey';

export interface AuthContext {
  authTime: number;
  amr: Amr[];
  /** The nonce given at /authorize, echoed by exchangeCode so the product can bind it to its own request. */
  nonce?: string;
  schoolId?: string;
  /** Never the student number: it stays in UniAuth (docs/14 §3). Products that need it ask `getSchoolStatus` for the signed-in person. */
  schoolClaims?: { affiliation?: string };
}

export type SessionStatus = 'ok' | 'locked' | 'deleted' | 'not_found';

export interface SessionCheck {
  status: SessionStatus;
  tokenVersion: number;
  consentsOutdated: boolean;
  user?: AuthUser;
  /**
   * Only with status 'deleted', and only when it is certain: the person deleted the account ('account'), or it was folded into another
   * one ('merged'; its data belongs to the surviving account). Absent = not known. A product may delete its data on 'account' alone.
   */
  deletion?: 'account' | 'merged';
}

export type ClientId = 'unibooks' | 'unicou';

// ── standing (docs/11-standing-sync.md §4) ──

export type ConsentDocument = 'cycleuni' | 'unibooks' | 'unicou';
export interface Scope {
  global: boolean;
  regions: string[];
  schools: string[];
}

export interface Restriction {
  kind: 'security_lock' | 'ban' | 'suspension';
  /** A code from the fixed catalogue (services/sanctions.ts: REASON_CODES); products show their own text for it. */
  reasonCode: string;
  /** What the person may be told. Always null for `security_lock` (a fixed generic text is shown). Never the internal note. */
  publicNote: string | null;
  /**
   * When ALL the sanctions in force are over: null as soon as one of them has no end (a ban, a security lock), otherwise the
   * latest end among them. A product may let the restriction lapse at this time by its own clock, so it must never be earlier
   * than the truth.
   */
  expiresAt: number | null;
  appealUrl: string | null;
}

/** A school verification as the standing carries it: no campus address, no student number (docs/11 §14). */
export interface VerificationSnapshot {
  id: string;
  regionCode: string;
  schoolId: string;
  method: 'email' | 'google' | 'staff' | 'student_id';
  verifiedAt: number;
  lastReverifiedAt: number | null;
  expiresAt: number | null;
  active: boolean;
  /** Active and not past `expiresAt` at `readAt`. A product that mirrors this decides again by its own clock with `expiresAt`. */
  live: boolean;
}

/** A person as UniAuth sees them, already filtered for the product that receives it. Events and `getStanding` share this shape. */
export interface Standing {
  userId: string;
  /** users.standing_version: apply only when greater than the version already held. */
  version: number;
  /** UniAuth's clock when it was read (ms). */
  readAt: number;
  status: 'ok' | 'locked' | 'deleted' | 'not_found';
  /** Only goes up; apply with MAX, independent of `version`. */
  tokenVersion: number;
  /** Set exactly when status is 'locked'. */
  restriction: Restriction | null;
  /** This product's roles only. Empty when locked or deleted. `dormant`: holds roles here but can only sign in by password, so the roles are empty until a passkey, Google, Apple or a school is added. */
  staff: {
    roles: { role: string; scopeType: 'global' | 'region' | 'school'; scopeValue: string }[];
    permissions: Record<string, Scope>;
    dormant: boolean;
  };
  terms: {
    /** For the two documents this product needs: the version the person holds when it is the current one, else null. */
    accepted: Partial<Record<ConsentDocument, string | null>>;
    /** The current version of the same documents and when it was published (ms; the ordering key). */
    current: Partial<Record<ConsentDocument, { version: string; publishedAt: number }>>;
  };
  /** Empty when locked or deleted. */
  school: {
    promptedAt: number | null;
    declared: { regionCode: string; schoolId: string; updatedAt: number }[];
    verifications: VerificationSnapshot[];
  };
}

/** `getStanding` and every successful sign-in carry the profile too (an event does not). `user` is set when status is 'ok'. */
export interface StandingResult extends Standing {
  user?: AuthUser;
}

/** `setLocale` answer: the stored locale and the account's new `profileVersion` (users.updated_at). No event follows (docs/02 §3.2). */
export interface SetLocaleResult {
  locale: 'zh-TW' | 'zh-HK' | 'en';
  profileVersion: number;
}

/** `createInvite`, and each entry of `createInvites` (docs/02 §3.4). */
export interface InviteResult {
  userId: string;
  /** A pending account was made for the address by this call. */
  created: boolean;
  /** The address already belongs to a real account, which was left alone. */
  activated: boolean;
  /** The date stored for a pending invite; null for a real account. */
  expiresAt: number | null;
}
