/**
 * MAIL_QUEUE consumer (design after UniBooks queues/email.ts): at-least-once delivery made idempotent with `mail_sent`,
 * a permanent Mailjet refusal acked (retrying cannot help), a transient failure retried, and nothing sensitive logged.
 */
import { eq } from 'drizzle-orm';
import { createDb, firstRow, mailSent } from '../db';
import type { Env } from '../env';
import { describeError } from '../lib/describeError';
import { now } from '../lib/time';
import { buildMail, type RenderedMail } from './render';
import type { MailMessage } from './types';

const MAILJET_TIMEOUT_MS = 10_000;

/** Mailjet refused this message itself (e.g. an invalid address): sending it again cannot succeed. */
export class MailjetRejected extends Error {
  constructor(readonly status: number) {
    super(`Mailjet rejected the message (${status})`);
  }
}

/** Mailjet credentials are missing outside development: transient from the queue's point of view (fix the secret, the retry works). */
export class MailNotConfigured extends Error {
  constructor() {
    super('Mailjet is not configured');
  }
}

/** A 4xx is about the message, except rate limiting (429), a timeout (408) and our own credentials (401/403). */
function isPermanentRejection(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
}

async function sendViaMailjet(env: Env, mail: RenderedMail): Promise<void> {
  const payload = {
    Messages: [
      {
        From: { Email: env.MAIL_FROM, Name: env.MAIL_FROM_NAME },
        To: [mail.name ? { Email: mail.to, Name: mail.name } : { Email: mail.to }],
        Subject: mail.subject,
        TextPart: mail.text,
        HTMLPart: mail.html,
      },
    ],
    ...(env.MAILJET_SANDBOX === '1' ? { SandboxMode: true } : {}),
  };
  const res = await fetch('https://api.mailjet.com/v3.1/send', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_SECRET_KEY}`), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(MAILJET_TIMEOUT_MS),
  });
  if (!res.ok) {
    // Status only: the body may echo the address.
    if (isPermanentRejection(res.status)) throw new MailjetRejected(res.status);
    throw new Error(`Mailjet API error (${res.status})`);
  }
}

export async function processMailMessage(msg: MailMessage, env: Env): Promise<void> {
  const mail = buildMail(msg, env);
  if (!mail) return;
  if (!env.MAILJET_API_KEY || !env.MAILJET_SECRET_KEY) {
    // Local development only: print the mail so a sign-up can be finished without a provider. Production never logs a body
    // (account links are bearer tokens).
    if (env.ENVIRONMENT === 'development') {
      console.log(`[mail:dev] to=${mail.to}\n${mail.subject}\n${mail.text}`);
      return;
    }
    // Anywhere else a missing key is a deployment fault, not a reason to drop the mail: throwing makes the queue retry
    // (backed off) and, after the last attempt, park the message in the DLQ, and handleMailQueue then does not mark it sent.
    throw new MailNotConfigured();
  }
  await sendViaMailjet(env, mail);
}

async function alreadySent(env: Env, id: string): Promise<boolean> {
  try {
    const row = await createDb(env.UNIAUTH_DB)
      .select({ ok: mailSent.messageId })
      .from(mailSent)
      .where(eq(mailSent.messageId, id))
      .then(firstRow);
    return row !== undefined;
  } catch {
    return false; // Bookkeeping only: a failed lookup never blocks a send.
  }
}

async function markSent(env: Env, id: string): Promise<void> {
  try {
    await createDb(env.UNIAUTH_DB).insert(mailSent).values({ messageId: id, sentAt: now() }).onConflictDoNothing();
  } catch (e) {
    console.warn('[mail] could not record a sent message', describeError(e));
  }
}

export async function handleMailQueue(batch: MessageBatch<MailMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    try {
      if (message.attempts > 1 && (await alreadySent(env, message.id))) {
        message.ack();
        continue;
      }
      await processMailMessage(message.body, env);
      await markSent(env, message.id);
      message.ack();
    } catch (error) {
      console.error(
        `[mail] failed to send ${message.body.type} mail`,
        error instanceof MailjetRejected || error instanceof MailNotConfigured ? error.message : 'transient error',
      );
      if (error instanceof MailjetRejected) message.ack();
      else message.retry({ delaySeconds: Math.min(30 * 2 ** (message.attempts - 1), 3600) });
    }
  }
}
