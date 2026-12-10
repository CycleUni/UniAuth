/** Types shared with the products (docs/02-rpc-api.md §2.2). The products import these as types only. */
export interface AuthUser {
  id: string;
  email: string;
  emailVerified: boolean;
  username: string | null;
  displayName: string;
  givenName: string | null;
  familyName: string | null;
  avatarUrl: string | null;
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
  schoolClaims?: { studentNo?: string; affiliation?: string };
}

export type SessionStatus = 'ok' | 'locked' | 'deleted' | 'not_found';

export interface SessionCheck {
  status: SessionStatus;
  tokenVersion: number;
  consentsOutdated: boolean;
  user?: AuthUser;
}

export type ClientId = 'unibooks' | 'unicou';
