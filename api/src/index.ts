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
export { OutboxRetry } from './durable-objects/OutboxRetry';
export { UniBooksClient, UniCouClient } from './rpc';

export default {
  fetch: app.fetch,
  // One cron, once a day (wrangler.jsonc). Nothing here needs to run sooner: see the comments on each job.
  async scheduled(_controller, env, ctx) {
    await withDb(ctx, () =>
      runJobs([
        // The safety net for refused events; the OutboxRetry alarm normally sends them within minutes.
        ['drainOutbox', () => drainOutbox(env)],
        // Suspensions that ended: settled at sign-in already; this switches the rest back on (no event: products lift by their own
        // clock, docs/11 S5).
        ['settleExpired', () => settleExpired(env)],
        ['cleanup', () => cleanup(env)],
        ['purgeEndedSanctions', () => purgeEndedSanctions(env)],
        ['schoolHousekeeping', () => schoolHousekeeping(env)],
        ['resealSchoolSecrets', () => resealSchoolSecrets(env)],
      ]),
    );
  },
  queue(batch, env, ctx) {
    return withDb(ctx, () => handleMailQueue(batch as MessageBatch<MailMessage>, env));
  },
} satisfies ExportedHandler<Env>;
