import { app } from './app';
import type { Env } from './env';
import { withDb } from './db';
import { runJobs } from './lib/jobs';
import { handleMailQueue } from './mail/queue';
import type { MailMessage } from './mail/types';
import { drainOutbox } from './services/events';
import { cleanup } from './services/invites';
import { schoolHousekeeping } from './services/school-review';
import { resealSchoolSecrets } from './services/sso';
import { purgeEndedSanctions, settleExpired } from './services/sanctions';

export { CodeStore } from './durable-objects/CodeStore';
export { UniBooksClient, UniCouClient } from './rpc';

const DAILY_CRON = '17 3 * * *';

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx) {
    await withDb(ctx, () =>
      runJobs([
        ['drainOutbox', () => drainOutbox(env)],
        // Suspensions that ended: switch the accounts back on (no event: products lift by their own clock, docs/11 S5).
        ['settleExpired', () => settleExpired(env)],
        // The daily run also does the housekeeping; the frequent one only retries events.
        ...(controller.cron === DAILY_CRON
          ? ([
              ['cleanup', () => cleanup(env)],
              ['purgeEndedSanctions', () => purgeEndedSanctions(env)],
              ['schoolHousekeeping', () => schoolHousekeeping(env)],
              ['resealSchoolSecrets', () => resealSchoolSecrets(env)],
            ] as const)
          : []),
      ]),
    );
  },
  queue(batch, env, ctx) {
    return withDb(ctx, () => handleMailQueue(batch as MessageBatch<MailMessage>, env));
  },
} satisfies ExportedHandler<Env>;
