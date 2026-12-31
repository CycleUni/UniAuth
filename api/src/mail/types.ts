/**
 * MAIL_QUEUE payloads (design after UniBooks queues/email.ts). Rendered by the consumer in the recipient's language; every
 * interpolated value is HTML-escaped; links are built against the site origin. Sent from services@cycleuni.com.
 */
export type AccountLinkKind = 'verifyEmail' | 'passwordReset' | 'emailChange' | 'schoolEmail';
export type SchoolNoticeKind = 'studentIdApproved' | 'studentIdRejected' | 'verificationRevoked' | 'verificationExpiring';

/** The languages the products and the account pages speak; also the values users.locale may hold. */
export const MAIL_LANGS = ['en', 'zh-TW', 'zh-HK'] as const;
export type MailLang = (typeof MAIL_LANGS)[number];

export type MailMessage =
  | {
      type: 'account_link';
      kind: AccountLinkKind;
      /** Address the link goes to (the new address for an email change). */
      to: string;
      /** Display name for the To: header ('' for none). */
      name: string;
      lang: MailLang;
      /** Path + query under the site origin, e.g. "/account/verify-email?id=…&token=…". */
      path: string;
      /** `verifyEmail` asked for by a school sign-in: the school, named so that a stranger knows what the mail is. */
      schoolName?: string;
      /** `passwordReset` for a domain whose school checks passwords: the mail says the school's password is not what this sets. */
      schoolPassword?: boolean;
    }
  | {
      /** A passkey was added: the owner hears about every new way in, so a stranger's addition is noticed. */
      type: 'passkey_added';
      to: string;
      name: string;
      lang: MailLang;
      passkeyName: string;
    }
  | {
      /** A change to the way in (new sign-in email asked for or made, password changed): the old mailbox hears of it. */
      type: 'security_notice';
      kind: 'emailChangeRequested' | 'emailChanged' | 'passwordChanged' | 'identityLinked';
      to: string;
      name: string;
      lang: MailLang;
      /** The address involved (masked) for the two email changes; the provider ("Google", "Apple") or the school id for `identityLinked`. */
      detail?: string;
      /** `schoolSignIn`: `detail` is a school id and the line is rendered from the catalog, so it follows the mail language. */
      detailKey?: 'schoolSignIn';
    }
  | {
      /** Someone tried to register an address that already has an account: a notice instead of a "that address is taken" answer. */
      type: 'account_exists';
      to: string;
      name: string;
      lang: MailLang;
    }
  | {
      /** The outcome of something the person did with their school (student-ID decision, revoked or expiring verification). */
      type: 'school_notice';
      kind: SchoolNoticeKind;
      to: string;
      name: string;
      lang: MailLang;
      /** Display name of the school in the recipient's language. */
      schoolName: string;
      /** Why (rejection or revocation reason), when there is one. */
      reason?: string;
      /** When the verification lapses (epoch ms), for `verificationExpiring`. */
      expiresAt?: number;
    }
  | {
      /** A school's administrators: an invitation, or the news that a platform administrator made this person one. */
      type: 'school_staff';
      kind: 'invite' | 'added';
      to: string;
      name: string;
      lang: MailLang;
      /** Display name of the school in the recipient's language. */
      schoolName: string;
      /** The invitation's link (path + query under the site origin). */
      path?: string;
    };
