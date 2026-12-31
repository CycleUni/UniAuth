import type { MailLang } from './types';

export const CATALOGS: Record<MailLang, Record<string, string>> = {
  en: {
    'schoolEmail.subject': 'CycleUni — confirm your school email',
    'schoolEmail.intro': 'Follow the link below to confirm that this school email address is yours (valid for 24 hours):',
    'schoolEmail.ignore': 'If you did not ask for this, ignore this email — nothing will happen.',
    'schoolEmail.button': 'Confirm school email',
    'schoolEmail.preheader': 'Confirm your school email address.',
    'schoolNotice.reason': 'Reason: {reason}',
    'schoolNotice.studentIdApproved.subject': 'CycleUni — your student ID was approved',
    'schoolNotice.studentIdApproved.intro': 'Your student ID for {school} was approved. Your school is now verified.',
    'schoolNotice.studentIdApproved.next': 'The verification is valid until {date}.',
    'schoolNotice.studentIdApproved.preheader': 'Your school is now verified.',
    'schoolNotice.studentIdRejected.subject': 'CycleUni — your student ID was not approved',
    'schoolNotice.studentIdRejected.intro': 'We could not approve your student ID for {school}.',
    'schoolNotice.studentIdRejected.next': 'You can send a new photo or verify with your school email instead.',
    'schoolNotice.studentIdRejected.preheader': 'Your student ID request was not approved.',
    'schoolNotice.verificationRevoked.subject': 'CycleUni — your school verification was removed',
    'schoolNotice.verificationRevoked.intro': 'Your school verification for {school} was removed by CycleUni staff.',
    'schoolNotice.verificationRevoked.next': 'You can verify again with your school email or student ID.',
    'schoolNotice.verificationRevoked.preheader': 'Your school verification was removed.',
    'schoolNotice.verificationExpiring.subject': 'CycleUni — your school verification is about to expire',
    'schoolNotice.verificationExpiring.intro': 'Your school verification for {school} expires on {date}.',
    'schoolNotice.verificationExpiring.next': 'Verify again before then to keep it.',
    'schoolNotice.verificationExpiring.preheader': 'Your school verification expires soon.',
    'verifyEmail.subject': 'CycleUni — confirm your email address',
    'verifyEmail.intro':
      'Thanks for creating a CycleUni account! Follow the link below to confirm this email address (valid for 24 hours):',
    'verifyEmail.ignore': 'If you did not sign up, ignore this email — nothing will happen.',
    'verifyEmail.school.intro':
      'An account at {school} asked to create a CycleUni account with this email address. If that was you, follow the link below to confirm the address (valid for 24 hours):',
    'verifyEmail.school.ignore': 'If you do not have that {school} account, ignore this email — do not confirm, and nothing will happen.',
    'passwordReset.subject': 'CycleUni — reset your password',
    'passwordReset.intro': 'Follow the link below to choose a new password (valid for 1 hour):',
    'passwordReset.school':
      'This sets a password for your CycleUni account. It does not change your school password, which is changed at your school.',
    'passwordReset.ignore': 'If you did not ask for this, ignore this email — your password will not change.',
    'passkeyAdded.subject': 'CycleUni — a passkey was added to your account',
    'passkeyAdded.intro': 'A new passkey can now sign in to your CycleUni account:',
    'passkeyAdded.notYou': 'If this was not you, reset your password right away and remove the passkey in your account settings:',
    'emailChange.subject': 'CycleUni — confirm your new sign-in email',
    'emailChange.intro': 'Follow the link below to move your CycleUni sign-in email to this address (valid for 1 hour):',
    'emailChange.ignore': 'If you did not ask for this, ignore this email — nothing about your account will change.',
    'notice.emailChangeRequested.subject': 'CycleUni — a new sign-in email was requested',
    'notice.emailChangeRequested.intro': 'Someone signed in to your CycleUni account and asked to move its sign-in email to:',
    'notice.emailChanged.subject': 'CycleUni — your sign-in email was changed',
    'notice.emailChanged.intro': 'The sign-in email of your CycleUni account was changed to:',
    'notice.identityLinked.subject': 'CycleUni — a new sign-in method was linked to your account',
    'notice.identityLinked.intro': 'This sign-in method can now be used to sign in to your CycleUni account:',
    'notice.identityLinked.school': 'School sign-in ({school})',
    'notice.passwordChanged.subject': 'CycleUni — your password was changed',
    'notice.passwordChanged.intro': 'The password of your CycleUni account was just changed.',
    'notice.notYou': 'If this was not you, reset your password right away:',
    'accountExists.subject': 'CycleUni — you already have an account',
    'accountExists.intro': 'Someone tried to create a CycleUni account with this email address, but it already has one.',
    'accountExists.signIn': 'If it was you, sign in here:',
    'accountExists.reset': 'Forgot your password? You can reset it here:',
    'accountExists.ignore': 'If it was not you, you can ignore this email.',
    'verifyEmail.button': 'Confirm email',
    'passwordReset.button': 'Reset password',
    'emailChange.button': 'Confirm new email',
    'accountExists.signInButton': 'Sign in',
    'accountExists.resetButton': 'Reset password',
    'notice.resetButton': 'Reset password',
    'verifyEmail.preheader': 'Confirm your email address to finish creating your account.',
    'passwordReset.preheader': 'Choose a new password for your CycleUni account.',
    'emailChange.preheader': 'Confirm this address as your new CycleUni sign-in email.',
    'passkeyAdded.preheader': 'A new passkey was added to your CycleUni account.',
    'notice.emailChangeRequested.preheader': 'Someone asked to change the sign-in email of your account.',
    'notice.emailChanged.preheader': 'The sign-in email of your account was changed.',
    'notice.passwordChanged.preheader': 'The password of your account was changed.',
    'notice.identityLinked.preheader': 'A new sign-in method was linked to your account.',
    'accountExists.preheader': 'This email address already has a CycleUni account.',
    'mail.fallback': 'If the button does not work, copy this link into your browser:',
    'mail.footer.auto': 'This is an automatic account and security message from CycleUni, sent to {email}. Please do not reply to it.',
    'mail.footer.terms': 'Terms of Service',
    'mail.footer.privacy': 'Privacy Notice',
    'mail.footer.support': 'Questions? {address}',
    'schoolStaff.invite.subject': 'CycleUni — invitation to help manage {school}',
    'schoolStaff.invite.intro':
      '{school} invites you to be one of its administrators on CycleUni. Open the link below and sign in with this email address (valid for 7 days):',
    'schoolStaff.invite.button': 'View invitation',
    'schoolStaff.invite.next': 'If you did not expect this, ignore this email — nothing will happen.',
    'schoolStaff.invite.preheader': 'You are invited to be a school administrator.',
    'schoolStaff.added.subject': 'CycleUni — you are now an administrator of {school}',
    'schoolStaff.added.intro': 'You were made an administrator of {school} on CycleUni.',
    'schoolStaff.added.next': 'If you did not expect this, please contact your school or CycleUni support.',
    'schoolStaff.added.preheader': 'You are now a school administrator.',
  },
  'zh-TW': {
    'schoolEmail.subject': 'CycleUni：請確認你的校園信箱',
    'schoolEmail.intro': '請按以下連結，確認這個校園信箱是你本人的（24 小時內有效）：',
    'schoolEmail.ignore': '如果你沒有提出這個要求，請忽略這封信，不會有任何事發生。',
    'schoolEmail.button': '確認校園信箱',
    'schoolEmail.preheader': '確認你的校園信箱。',
    'schoolNotice.reason': '原因：{reason}',
    'schoolNotice.studentIdApproved.subject': 'CycleUni：你的學生證已通過審核',
    'schoolNotice.studentIdApproved.intro': '你在 {school} 的學生證已通過審核，學校身分已驗證。',
    'schoolNotice.studentIdApproved.next': '驗證有效至 {date}。',
    'schoolNotice.studentIdApproved.preheader': '你的學校身分已驗證。',
    'schoolNotice.studentIdRejected.subject': 'CycleUni：你的學生證未通過審核',
    'schoolNotice.studentIdRejected.intro': '我們無法核准你在 {school} 的學生證。',
    'schoolNotice.studentIdRejected.next': '你可以重新上傳照片，或改用校園信箱驗證。',
    'schoolNotice.studentIdRejected.preheader': '你的學生證申請未通過。',
    'schoolNotice.verificationRevoked.subject': 'CycleUni：你的學校驗證已被移除',
    'schoolNotice.verificationRevoked.intro': '你在 {school} 的學校驗證已被 CycleUni 工作人員移除。',
    'schoolNotice.verificationRevoked.next': '你可以用校園信箱或學生證重新驗證。',
    'schoolNotice.verificationRevoked.preheader': '你的學校驗證已被移除。',
    'schoolNotice.verificationExpiring.subject': 'CycleUni：你的學校驗證即將到期',
    'schoolNotice.verificationExpiring.intro': '你在 {school} 的學校驗證將於 {date} 到期。',
    'schoolNotice.verificationExpiring.next': '請在到期前重新驗證，以繼續保留。',
    'schoolNotice.verificationExpiring.preheader': '你的學校驗證即將到期。',
    'verifyEmail.subject': 'CycleUni：請驗證你的 Email',
    'verifyEmail.intro': '感謝建立 CycleUni 帳號！請按以下連結驗證這個 Email（24 小時內有效）：',
    'verifyEmail.ignore': '如果你沒有註冊，請忽略這封信，不會有任何事發生。',
    'verifyEmail.school.intro':
      '有人用{school}的學校帳號，要以這個 Email 建立 CycleUni 帳號。如果是你，請按以下連結驗證這個 Email（24 小時內有效）：',
    'verifyEmail.school.ignore': '如果那不是你的{school}帳號，請忽略這封信、不要驗證，不會有任何事發生。',
    'passwordReset.subject': 'CycleUni：重設密碼',
    'passwordReset.intro': '請按以下連結設定新密碼（1 小時內有效）：',
    'passwordReset.school': '這是設定你的 CycleUni 帳號密碼，不會改變學校的密碼；學校密碼請到學校修改。',
    'passwordReset.ignore': '如果你沒有提出這個要求，請忽略這封信，你的密碼不會改變。',
    'passkeyAdded.subject': 'CycleUni：你的帳號新增了一把通行密鑰',
    'passkeyAdded.intro': '以下通行密鑰現在可以用來登入你的 CycleUni 帳號：',
    'passkeyAdded.notYou': '如果不是你本人操作，請立刻重設密碼，並到帳號設定移除這把通行密鑰：',
    'emailChange.subject': 'CycleUni：確認新的登入 Email',
    'emailChange.intro': '請按以下連結，把 CycleUni 的登入 Email 改為這個地址（1 小時內有效）：',
    'emailChange.ignore': '如果你沒有提出這個要求，請忽略這封信，你的帳號不會有任何變動。',
    'notice.emailChangeRequested.subject': 'CycleUni：有人要求更改登入 Email',
    'notice.emailChangeRequested.intro': '有人登入了你的 CycleUni 帳號，並要求把登入 Email 改為：',
    'notice.emailChanged.subject': 'CycleUni：你的登入 Email 已變更',
    'notice.emailChanged.intro': '你的 CycleUni 帳號登入 Email 已改為：',
    'notice.identityLinked.subject': 'CycleUni：你的帳號連結了新的登入方式',
    'notice.identityLinked.intro': '以下登入方式現在可以用來登入你的 CycleUni 帳號：',
    'notice.identityLinked.school': '學校登入（{school}）',
    'notice.passwordChanged.subject': 'CycleUni：你的密碼已變更',
    'notice.passwordChanged.intro': '你的 CycleUni 帳號密碼剛剛被變更。',
    'notice.notYou': '如果不是你本人操作，請立刻重設密碼：',
    'accountExists.subject': 'CycleUni：你已經有帳號了',
    'accountExists.intro': '有人用這個 Email 嘗試建立 CycleUni 帳號，但這個地址已經有帳號。',
    'accountExists.signIn': '如果是你，請從這裡登入：',
    'accountExists.reset': '忘記密碼？可以從這裡重設：',
    'accountExists.ignore': '如果不是你，請忽略這封信。',
    'verifyEmail.button': '驗證 Email',
    'passwordReset.button': '重設密碼',
    'emailChange.button': '確認新 Email',
    'accountExists.signInButton': '登入',
    'accountExists.resetButton': '重設密碼',
    'notice.resetButton': '重設密碼',
    'verifyEmail.preheader': '驗證你的 Email，完成建立帳號。',
    'passwordReset.preheader': '為你的 CycleUni 帳號設定新密碼。',
    'emailChange.preheader': '確認這個地址作為你新的 CycleUni 登入 Email。',
    'passkeyAdded.preheader': '你的 CycleUni 帳號新增了一把通行密鑰。',
    'notice.emailChangeRequested.preheader': '有人要求更改你帳號的登入 Email。',
    'notice.emailChanged.preheader': '你帳號的登入 Email 已變更。',
    'notice.passwordChanged.preheader': '你帳號的密碼已變更。',
    'notice.identityLinked.preheader': '你的帳號連結了新的登入方式。',
    'accountExists.preheader': '這個 Email 已經有 CycleUni 帳號。',
    'mail.fallback': '如果按鈕無法使用，請複製以下連結到瀏覽器：',
    'mail.footer.auto': '這是 CycleUni 帳號系統自動寄出的帳號與安全通知，寄給 {email}，請勿直接回覆。',
    'mail.footer.terms': '服務條款',
    'mail.footer.privacy': '隱私權政策',
    'mail.footer.support': '有問題？{address}',
    'schoolStaff.invite.subject': 'CycleUni：邀請你協助管理{school}',
    'schoolStaff.invite.intro': '{school}邀請你擔任它在 CycleUni 上的管理員。請開啟下方連結，並用這個 Email 登入（連結 7 天內有效）：',
    'schoolStaff.invite.button': '查看邀請',
    'schoolStaff.invite.next': '如果你沒有預期收到這封信，請忽略，什麼都不會發生。',
    'schoolStaff.invite.preheader': '邀請你擔任學校管理員。',
    'schoolStaff.added.subject': 'CycleUni：你已成為{school}的管理員',
    'schoolStaff.added.intro': '你在 CycleUni 上已被設為{school}的管理員。',
    'schoolStaff.added.next': '如果你沒有預期這件事，請聯絡你的學校或 CycleUni 客服。',
    'schoolStaff.added.preheader': '你已成為學校管理員。',
  },
  'zh-HK': {
    'schoolEmail.subject': 'CycleUni：請確認你的校園電郵地址',
    'schoolEmail.intro': '請按以下連結，確認這個校園電郵地址是你本人的（24 小時內有效）：',
    'schoolEmail.ignore': '如果你沒有提出這個要求，請忽略這封電郵，不會有任何事情發生。',
    'schoolEmail.button': '確認校園電郵',
    'schoolEmail.preheader': '確認你的校園電郵地址。',
    'schoolNotice.reason': '原因：{reason}',
    'schoolNotice.studentIdApproved.subject': 'CycleUni：你的學生證已通過審核',
    'schoolNotice.studentIdApproved.intro': '你在 {school} 的學生證已通過審核，學校身分已驗證。',
    'schoolNotice.studentIdApproved.next': '驗證有效至 {date}。',
    'schoolNotice.studentIdApproved.preheader': '你的學校身分已驗證。',
    'schoolNotice.studentIdRejected.subject': 'CycleUni：你的學生證未通過審核',
    'schoolNotice.studentIdRejected.intro': '我們無法核准你在 {school} 的學生證。',
    'schoolNotice.studentIdRejected.next': '你可以重新上載相片，或改用校園電郵驗證。',
    'schoolNotice.studentIdRejected.preheader': '你的學生證申請未通過。',
    'schoolNotice.verificationRevoked.subject': 'CycleUni：你的學校驗證已被移除',
    'schoolNotice.verificationRevoked.intro': '你在 {school} 的學校驗證已被 CycleUni 工作人員移除。',
    'schoolNotice.verificationRevoked.next': '你可以用校園電郵或學生證重新驗證。',
    'schoolNotice.verificationRevoked.preheader': '你的學校驗證已被移除。',
    'schoolNotice.verificationExpiring.subject': 'CycleUni：你的學校驗證即將到期',
    'schoolNotice.verificationExpiring.intro': '你在 {school} 的學校驗證將於 {date} 到期。',
    'schoolNotice.verificationExpiring.next': '請在到期前重新驗證，以繼續保留。',
    'schoolNotice.verificationExpiring.preheader': '你的學校驗證即將到期。',
    'verifyEmail.subject': 'CycleUni：請驗證你的電郵地址',
    'verifyEmail.intro': '多謝你建立 CycleUni 帳戶！請按以下連結驗證這個電郵地址（24 小時內有效）：',
    'verifyEmail.ignore': '如果你沒有註冊，請忽略這封電郵，不會有任何事情發生。',
    'verifyEmail.school.intro':
      '有人用{school}的學校帳戶，要以這個電郵地址建立 CycleUni 帳戶。如果是你，請按以下連結驗證這個電郵地址（24 小時內有效）：',
    'verifyEmail.school.ignore': '如果那不是你的{school}帳戶，請不用理會這封電郵、不要驗證，不會有任何事情發生。',
    'passwordReset.subject': 'CycleUni：重設密碼',
    'passwordReset.intro': '請按以下連結設定新密碼（1 小時內有效）：',
    'passwordReset.school': '這是設定你的 CycleUni 帳戶密碼，不會更改學校的密碼；學校密碼請到學校更改。',
    'passwordReset.ignore': '如果你沒有提出這個要求，請忽略這封電郵，你的密碼不會改變。',
    'passkeyAdded.subject': 'CycleUni：你的帳戶新增了一把通行密鑰',
    'passkeyAdded.intro': '以下通行密鑰現在可以用來登入你的 CycleUni 帳戶：',
    'passkeyAdded.notYou': '如果並非你本人操作，請立即重設密碼，並到帳戶設定移除這把通行密鑰：',
    'emailChange.subject': 'CycleUni：確認新的登入電郵地址',
    'emailChange.intro': '請按以下連結，把 CycleUni 的登入電郵地址更改為這個地址（1 小時內有效）：',
    'emailChange.ignore': '如果你沒有提出這個要求，請忽略這封電郵，你的帳戶不會有任何變動。',
    'notice.emailChangeRequested.subject': 'CycleUni：有人要求更改登入電郵地址',
    'notice.emailChangeRequested.intro': '有人登入了你的 CycleUni 帳戶，並要求把登入電郵地址更改為：',
    'notice.emailChanged.subject': 'CycleUni：你的登入電郵地址已更改',
    'notice.emailChanged.intro': '你的 CycleUni 帳戶登入電郵地址已更改為：',
    'notice.identityLinked.subject': 'CycleUni：你的帳戶連結了新的登入方式',
    'notice.identityLinked.intro': '以下登入方式現在可以用來登入你的 CycleUni 帳戶：',
    'notice.identityLinked.school': '學校登入（{school}）',
    'notice.passwordChanged.subject': 'CycleUni：你的密碼已更改',
    'notice.passwordChanged.intro': '你的 CycleUni 帳戶密碼剛剛被更改。',
    'notice.notYou': '如果並非你本人操作，請立即重設密碼：',
    'accountExists.subject': 'CycleUni：你已經有帳戶了',
    'accountExists.intro': '有人用這個電郵地址嘗試建立 CycleUni 帳戶，但這個地址已經有帳戶。',
    'accountExists.signIn': '如果是你，請從這裏登入：',
    'accountExists.reset': '忘記密碼？可以從這裏重設：',
    'accountExists.ignore': '如果不是你，請忽略這封電郵。',
    'verifyEmail.button': '驗證電郵',
    'passwordReset.button': '重設密碼',
    'emailChange.button': '確認新電郵地址',
    'accountExists.signInButton': '登入',
    'accountExists.resetButton': '重設密碼',
    'notice.resetButton': '重設密碼',
    'verifyEmail.preheader': '驗證你的電郵地址，完成建立帳戶。',
    'passwordReset.preheader': '為你的 CycleUni 帳戶設定新密碼。',
    'emailChange.preheader': '確認這個地址作為你新的 CycleUni 登入電郵地址。',
    'passkeyAdded.preheader': '你的 CycleUni 帳戶新增了一把通行密鑰。',
    'notice.emailChangeRequested.preheader': '有人要求更改你帳戶的登入電郵地址。',
    'notice.emailChanged.preheader': '你帳戶的登入電郵地址已更改。',
    'notice.passwordChanged.preheader': '你帳戶的密碼已更改。',
    'notice.identityLinked.preheader': '你的帳戶連結了新的登入方式。',
    'accountExists.preheader': '這個電郵地址已經有 CycleUni 帳戶。',
    'mail.fallback': '如果按鈕無法使用，請複製以下連結到瀏覽器：',
    'mail.footer.auto': '這是 CycleUni 帳戶系統自動發出的帳戶及安全通知，發送至 {email}，請勿直接回覆。',
    'mail.footer.terms': '服務條款',
    'mail.footer.privacy': '私隱聲明',
    'mail.footer.support': '有查詢？{address}',
    'schoolStaff.invite.subject': 'CycleUni：邀請你協助管理{school}',
    'schoolStaff.invite.intro': '{school}邀請你擔任它在 CycleUni 上的管理員。請開啟下方連結，並用這個電郵地址登入（連結 7 天內有效）：',
    'schoolStaff.invite.button': '查看邀請',
    'schoolStaff.invite.next': '如果你沒有預期收到這封電郵，請不用理會，不會有任何改動。',
    'schoolStaff.invite.preheader': '邀請你擔任學校管理員。',
    'schoolStaff.added.subject': 'CycleUni：你已成為{school}的管理員',
    'schoolStaff.added.intro': '你在 CycleUni 上已被設為{school}的管理員。',
    'schoolStaff.added.next': '如果你沒有預期這件事，請聯絡你的學校或 CycleUni 客戶服務。',
    'schoolStaff.added.preheader': '你已成為學校管理員。',
  },
};

/** No fallback to another language: a missing key shows as the key (the catalogs test keeps the key sets identical). */
export function t(lang: MailLang, key: string): string {
  return CATALOGS[lang][key] ?? key;
}

/**
 * Locale / Accept-Language tag → a mail language. Only the first tag of a list is read. zh with a HK or MO region (zh-HK, zh-MO,
 * zh-Hant-HK, any case, '_' or '-') → zh-HK; any other zh → zh-TW; everything else (and null, '', junk) → en.
 */
export function pickMailLang(raw: string | null | undefined): MailLang {
  const first = (raw ?? '').split(',')[0]?.split(';')[0] ?? '';
  const parts = first.trim().toLowerCase().replace(/_/g, '-').split('-');
  if (parts[0] !== 'zh') return 'en';
  return parts.slice(1).some((p) => p === 'hk' || p === 'mo') ? 'zh-HK' : 'zh-TW';
}

/** Where a mail's language can come from. The recipient's stored preference is strongest; a request hint never overrides it. */
export interface LangHint {
  /** A per-request language (RPC / HTTP `locale`): the page or product language of whoever asked, used only as a fallback. */
  locale?: string | null | undefined;
  /** The raw Accept-Language header, HTTP routes only. */
  acceptLanguage?: string | null | undefined;
}

const given = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * The recipient's stored locale → explicit `locale` → Accept-Language → en. Mail follows the recipient: when the requester is
 * someone else (a password reset for another person, an address that belongs to another account), their language must not
 * decide the language of a mail they will never read. Callers pass the recipient's stored locale, never the requester's.
 */
export function resolveMailLang(hint: LangHint | undefined, stored?: string | null): MailLang {
  if (given(stored)) return pickMailLang(stored);
  if (given(hint?.locale)) return pickMailLang(hint.locale);
  if (given(hint?.acceptLanguage)) return pickMailLang(hint.acceptLanguage);
  return 'en';
}

/**
 * For an account nobody has claimed yet (a roster invite, an unconfirmed sign-up): its stored locale is provisional (the invite
 * source's language, or the column default), not the recipient's choice, so the language of the person claiming it now wins.
 * Explicit `locale` → the provisional stored locale → Accept-Language → en. Claiming the account stores the result.
 */
export function resolveUnclaimedMailLang(hint: LangHint | undefined, provisional?: string | null): MailLang {
  if (given(hint?.locale)) return pickMailLang(hint.locale);
  if (given(provisional)) return pickMailLang(provisional);
  if (given(hint?.acceptLanguage)) return pickMailLang(hint.acceptLanguage);
  return 'en';
}
