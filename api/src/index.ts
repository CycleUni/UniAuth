import { app } from './app';
import type { Env } from './env';
import { handleMailQueue } from './mail/queue';
import type { MailMessage } from './mail/types';
import { cleanup } from './services/invites';

export { CodeStore } from './durable-objects/CodeStore';
export { UniBooksClient, UniCouClient } from './rpc';

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    await cleanup(env);
  },
  queue(batch, env) {
    return handleMailQueue(batch as MessageBatch<MailMessage>, env);
  },
} satisfies ExportedHandler<Env>;
