import { DurableObject } from 'cloudflare:workers';
import { withDb } from '../db';
import type { Env } from '../env';
import { drainOutboxRound } from '../services/events';

/**
 * Sends again what the event queues refused, soon after they refused it, instead of a cron every few minutes. One object for the
 * whole Worker (`idFromName('outbox')`). It does nothing until an event lands in `event_outbox`; then `arm()` sets one alarm, and the
 * alarm drains the outbox, backing off while the queue keeps refusing. When the outbox is empty it goes quiet again. The daily cron
 * drains too, so an event is never stuck longer than a day even after the last back-off step.
 *
 * Cost: nothing while the queues work. While they don't: one request per refusal (`arm`, a no-op when an alarm is already set) and one
 * alarm per back-off step, each a single storage write.
 */
export class OutboxRetry extends DurableObject<Env> {
  async arm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + RETRY_DELAYS[0]);
  }

  async alarm(): Promise<void> {
    const { pending } = await withDb(undefined, () => drainOutboxRound(this.env));
    if (!pending) {
      await this.ctx.storage.delete('step');
      return;
    }
    const step = ((await this.ctx.storage.get<number>('step')) ?? 0) + 1;
    if (step >= RETRY_DELAYS.length) {
      await this.ctx.storage.delete('step'); // the daily cron takes over; the next refusal starts again from the first step
      return;
    }
    await this.ctx.storage.put('step', step);
    await this.ctx.storage.setAlarm(Date.now() + (RETRY_DELAYS[step] ?? RETRY_DELAYS[0]));
  }
}

/** Minutes after the first refusal, then between rounds while the queue still refuses: 1, 5, 30, 120, 360. */
export const RETRY_DELAYS = [1, 5, 30, 120, 360].map((m) => m * 60_000) as [number, ...number[]];

/** Ask for a retry soon. Never throws: the daily cron still drains the outbox. */
export async function armOutboxRetry(env: Env): Promise<void> {
  try {
    await env.UNIAUTH_OUTBOX_RETRY.get(env.UNIAUTH_OUTBOX_RETRY.idFromName('outbox')).arm();
  } catch (e) {
    console.error('outbox retry not armed', e instanceof Error ? e.message : 'unknown');
  }
}
