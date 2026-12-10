import type { MailLang } from './types';

export const CATALOGS: Record<MailLang, Record<string, string>> = {
  en: {
    'verifyEmail.subject': 'CycleUni — confirm your email address',
    'verifyEmail.intro':
      'Thanks for creating a CycleUni account! Follow the link below to confirm this email address (valid for 24 hours):',
    'verifyEmail.ignore': 'If you did not sign up, ignore this email — nothing will happen.',
    'passwordReset.subject': 'CycleUni — reset your password',
    'passwordReset.intro': 'Follow the link below to choose a new password (valid for 1 hour):',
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
    'notice.passwordChanged.subject': 'CycleUni — your password was changed',
    'notice.passwordChanged.intro': 'The password of your CycleUni account was just changed.',
    'notice.notYou': 'If this was not you, reset your password right away:',
    'accountExists.subject': 'CycleUni — you already have an account',
    'accountExists.intro': 'Someone tried to create a CycleUni account with this email address, but it already has one.',
    'accountExists.signIn': 'If it was you, sign in here:',
    'accountExists.reset': 'Forgot your password? You can reset it here:',
    'accountExists.ignore': 'If it was not you, you can ignore this email.',
  },
  'zh-TW': {
    'verifyEmail.subject': 'CycleUni：請驗證你的 Email',
    'verifyEmail.intro': '感謝建立 CycleUni 帳號！請按以下連結驗證這個 Email（24 小時內有效）：',
    'verifyEmail.ignore': '如果你沒有註冊，請忽略這封信，不會有任何事發生。',
    'passwordReset.subject': 'CycleUni：重設密碼',
    'passwordReset.intro': '請按以下連結設定新密碼（1 小時內有效）：',
    'passwordReset.ignore': '如果你沒有提出這個要求，請忽略這封信，你的密碼不會改變。',
    'passkeyAdded.subject': 'CycleUni：你的帳號新增了一把 passkey',
    'passkeyAdded.intro': '以下 passkey 現在可以用來登入你的 CycleUni 帳號：',
    'passkeyAdded.notYou': '如果不是你本人操作，請立刻重設密碼，並到帳號設定移除這把 passkey：',
    'emailChange.subject': 'CycleUni：確認新的登入 Email',
    'emailChange.intro': '請按以下連結，把 CycleUni 的登入 Email 改為這個地址（1 小時內有效）：',
    'emailChange.ignore': '如果你沒有提出這個要求，請忽略這封信，你的帳號不會有任何變動。',
    'notice.emailChangeRequested.subject': 'CycleUni：有人要求更改登入 Email',
    'notice.emailChangeRequested.intro': '有人登入了你的 CycleUni 帳號，並要求把登入 Email 改為：',
    'notice.emailChanged.subject': 'CycleUni：你的登入 Email 已變更',
    'notice.emailChanged.intro': '你的 CycleUni 帳號登入 Email 已改為：',
    'notice.passwordChanged.subject': 'CycleUni：你的密碼已變更',
    'notice.passwordChanged.intro': '你的 CycleUni 帳號密碼剛剛被變更。',
    'notice.notYou': '如果不是你本人操作，請立刻重設密碼：',
    'accountExists.subject': 'CycleUni：你已經有帳號了',
    'accountExists.intro': '有人用這個 Email 嘗試建立 CycleUni 帳號，但這個地址已經有帳號。',
    'accountExists.signIn': '如果是你，請從這裡登入：',
    'accountExists.reset': '忘記密碼？可以從這裡重設：',
    'accountExists.ignore': '如果不是你，請忽略這封信。',
  },
};

export function t(lang: MailLang, key: string): string {
  return CATALOGS[lang][key] ?? CATALOGS.en[key] ?? key;
}

/** Accept-Language / locale tag → a mail language: any zh → zh-TW, everything else English. */
export function pickMailLang(raw: string | null | undefined): MailLang {
  return (raw ?? '').trim().toLowerCase().startsWith('zh') ? 'zh-TW' : 'en';
}
