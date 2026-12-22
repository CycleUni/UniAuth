/** What an account can sign in with, as GET /me/overview lists it. */
export interface SignInMethods {
  /** Google, Apple and school accounts: each one counts. */
  identities: readonly unknown[];
  hasPassword: boolean;
  /** Each passkey counts. */
  passkeys: readonly unknown[];
}

/**
 * Whether one of the methods may be removed: another one has to remain. The same count as the server's (`methodCount` in
 * api/src/services/profile.ts, `deletePasskeyFor` in passkeys.ts), which decides in the end and also keeps a staff member's last passkey.
 */
export const canRemoveMethod = (m: SignInMethods): boolean => m.identities.length + (m.hasPassword ? 1 : 0) + m.passkeys.length > 1;
