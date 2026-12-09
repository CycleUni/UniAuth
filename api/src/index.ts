import { app } from './app';
import type { Env } from './env';

export { CodeStore } from './durable-objects/CodeStore';
export { UniBooksClient, UniCouClient } from './rpc';

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
