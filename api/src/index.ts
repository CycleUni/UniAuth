import { app } from './app';
import type { Env } from './env';
import { handleMailQueue } from './mail/queue';
import type { MailMessage } from './mail/types';
import { drainOutbox } from './services/events';
import { cleanup } from './services/invites';
import { schoolHousekeeping } from './services/school-review';

export { CodeStore } from './durable-objects/CodeStore';
export { UniBooksClient, UniCouClient } from './rpc';

const DAILY_CRON = '17 3 * * *';

export default {
  fetch: app.fetch,
  async scheduled(controller, env) {
    await drainOutbox(env);
    // The daily run also does the housekeeping; the frequent one only retries events.
    if (controller.cron === DAILY_CRON) {
      await cleanup(env);
      // Own try: a failure in one daily job must not skip the other.
      try {
        await schoolHousekeeping(env);
      } catch (e) {
        console.error('school housekeeping failed', e instanceof Error ? e.message : 'unknown');
      }
    }
  },
  queue(batch, env) {
    return handleMailQueue(batch as MessageBatch<MailMessage>, env);
  },
} satisfies ExportedHandler<Env>;
