import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { runJobs } from '../src/lib/jobs';

const controller = (cron: string) => ({ cron, scheduledTime: Date.now(), noRetry() {} }) as ScheduledController;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

describe('scheduled jobs', () => {
  afterEach(() => vi.restoreAllMocks());

  it('runJobs runs every job in order even when one throws, and logs each failure under a stable tag', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ran: string[] = [];
    await runJobs([
      ['a', () => Promise.resolve(void ran.push('a'))],
      ['b', () => Promise.reject(new Error('boom'))],
      ['c', () => Promise.resolve(void ran.push('c'))],
      [
        'd',
        () => {
          throw 'not an error'; // eslint-disable-line @typescript-eslint/only-throw-error
        },
      ],
      ['e', () => Promise.resolve(void ran.push('e'))],
    ]);
    expect(ran).toEqual(['a', 'c', 'e']);
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith('[cron] job=b failed', 'boom');
    expect(error).toHaveBeenCalledWith('[cron] job=d failed', 'unknown');
  });

  it('scheduled() survives a database that fails every call: every job is attempted and logged, nothing is thrown', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = new Proxy(env.UNIAUTH_DB, {
      get(target, prop) {
        if (prop === 'prepare' || prop === 'batch' || prop === 'exec') {
          return () => {
            throw new Error('d1 down');
          };
        }
        return Reflect.get(target, prop) as unknown;
      },
    });
    await worker.scheduled?.(controller('17 3 * * *'), { ...env, UNIAUTH_DB: broken }, ctx);
    const tags = error.mock.calls.map((c) => c[0]);
    for (const job of ['drainOutbox', 'settleExpired', 'cleanup', 'purgeEndedSanctions', 'schoolHousekeeping', 'resealSchoolSecrets']) {
      expect(tags).toContain(`[cron] job=${job} failed`);
    }
    error.mockClear();
    await worker.scheduled?.(controller('*/10 * * * *'), { ...env, UNIAUTH_DB: broken }, ctx);
    expect(error.mock.calls.map((c) => c[0])).toEqual(['[cron] job=drainOutbox failed', '[cron] job=settleExpired failed']);
  });

  it('the frequent run only retries events and settles suspensions; the daily one also cleans up', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await worker.scheduled?.(controller('*/10 * * * *'), env, ctx);
    await worker.scheduled?.(controller('17 3 * * *'), env, ctx);
    expect(error).not.toHaveBeenCalled();
  });
});
