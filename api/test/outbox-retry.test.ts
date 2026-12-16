import { env } from 'cloudflare:workers';
import { listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RETRY_DELAYS, type OutboxRetry } from '../src/durable-objects/OutboxRetry';
import { publishEvent } from '../src/services/events';
import { d1 } from './pg';

// Refused events are retried by one Durable Object's alarm, only while the outbox has something (no polling cron).
const stub = () => env.UNIAUTH_OUTBOX_RETRY.get(env.UNIAUTH_OUTBOX_RETRY.idFromName('outbox'));
const alarmAt = () => runInDurableObject(stub(), (_o: OutboxRetry, state) => state.storage.getAlarm());
const step = () => runInDurableObject(stub(), (_o: OutboxRetry, state) => state.storage.get<number>('step'));
const outbox = async (tag: string) =>
  (await d1.prepare('SELECT COUNT(*)::int AS n FROM event_outbox WHERE payload LIKE ?').bind(`%${tag}%`).first<{ n: number }>())?.n;

describe('OutboxRetry', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sets no alarm while the queues accept everything', async () => {
    vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockResolvedValue({ metadata: {} } as never);
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockResolvedValue({ metadata: {} } as never);
    await publishEvent(env, { type: 'consent.changed', document: 'cycleuni', version: 'retry-none', publishedAt: 1 });
    expect(await listDurableObjectIds(env.UNIAUTH_OUTBOX_RETRY)).toHaveLength(0);
  });

  it('a refused event arms one alarm a minute out; the alarm sends it and goes quiet', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const unicou = vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockRejectedValue(new Error('down'));
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockResolvedValue({ metadata: {} } as never);
    const before = Date.now();
    await publishEvent(env, { type: 'consent.changed', document: 'cycleuni', version: 'retry-1', publishedAt: 1 });
    await publishEvent(env, { type: 'consent.changed', document: 'cycleuni', version: 'retry-2', publishedAt: 1 });
    expect(await outbox('retry-')).toBe(2);
    const first = await alarmAt();
    expect(first).toBeGreaterThanOrEqual(before + RETRY_DELAYS[0]);
    expect(first).toBeLessThan(Date.now() + RETRY_DELAYS[0] + 1000); // the second refusal did not move it

    unicou.mockResolvedValue({ metadata: {} } as never);
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(await outbox('retry-')).toBe(0);
    expect(await alarmAt()).toBeNull();
    expect(await step()).toBeUndefined();
  });

  it('backs off while the queue keeps refusing, then leaves the rest to the daily cron', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockRejectedValue(new Error('down'));
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockResolvedValue({ metadata: {} } as never);
    await publishEvent(env, { type: 'consent.changed', document: 'cycleuni', version: 'retry-slow', publishedAt: 1 });
    for (const [i, delay] of RETRY_DELAYS.entries()) {
      if (i === 0) continue;
      const before = Date.now();
      expect(await runDurableObjectAlarm(stub())).toBe(true);
      expect(await step()).toBe(i);
      const next = (await alarmAt()) ?? 0;
      expect(next).toBeGreaterThanOrEqual(before + delay);
      expect(next).toBeLessThan(Date.now() + delay + 1000);
    }
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(await alarmAt()).toBeNull(); // last step: no new alarm
    expect(await step()).toBeUndefined();
    expect(await outbox('retry-slow')).toBe(1); // still kept for the daily cron
  });
});
