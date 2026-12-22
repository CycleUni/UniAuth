import type { Env } from '../env';
import { resolveMailLang, type LangHint } from '../mail/locales';
import type { UserRow } from './users';

/**
 * Tell the account's own address that a sign-in method (Google, Apple, a school's sign-in) was linked to it. The owner of the mailbox
 * hears of every new way in, whoever added it: a link made by e-mail match (`identity.link` in the audit trail) must not be silent.
 * The queue being down never fails the sign-in or the linking.
 */
export async function notifyIdentityLinked(
  env: Env,
  user: Pick<UserRow, 'email' | 'display_name' | 'locale'>,
  // A provider name ("Google", "Apple") is language-neutral; a school sign-in passes its school id and is rendered from the
  // mail catalog, so the line follows the recipient's language instead of being fixed English.
  provider: string | { schoolId: string },
  hint?: LangHint,
): Promise<void> {
  try {
    await env.UNIAUTH_MAIL_QUEUE.send({
      type: 'security_notice',
      kind: 'identityLinked',
      to: user.email,
      name: user.display_name,
      lang: resolveMailLang(hint, user.locale),
      ...(typeof provider === 'string'
        ? { detail: provider }
        : { detail: provider.schoolId, detailKey: 'schoolSignIn' as const }),
    });
  } catch (e) {
    console.error('identity link notice not queued', e instanceof Error ? e.message : 'unknown');
  }
}
