import { DurableObject } from 'cloudflare:workers';

/**
 * Single-use, short-lived values (authorization codes, WebAuthn challenges): `put` stores with a TTL,
 * `take` returns the value once and deletes it atomically (a Durable Object runs requests one at a time).
 * Address it by `idFromName(hash(key))` so each key lives in its own object.
 *
 * The same objects count attempts in fixed windows (services/school-password.ts): a Durable Object runs one request at a time,
 * so a place taken is taken, however many ask at once. An object is used for one or the other, never both.
 */
export class CodeStore extends DurableObject {
  async put(value: string, ttlMs: number): Promise<void> {
    const expiresAt = Date.now() + ttlMs;
    await Promise.all([this.ctx.storage.put('v', { value, expiresAt }), this.ctx.storage.setAlarm(expiresAt)]);
  }

  async take(): Promise<string | null> {
    const entry = await this.ctx.storage.get<{ value: string; expiresAt: number }>('v');
    if (!entry) return null;
    await Promise.all([this.ctx.storage.deleteAll(), this.ctx.storage.deleteAlarm()]);
    return entry.expiresAt >= Date.now() ? entry.value : null;
  }

  /** Take one of `limit` places in the window of counter `name`; false when none is left. */
  async reserve(name: string, limit: number, windowMs: number): Promise<boolean> {
    const counter = await this.counter(name);
    if ((counter?.n ?? 0) >= limit) return false;
    const until = counter?.until ?? Date.now() + windowMs;
    await this.ctx.storage.put(name, { n: (counter?.n ?? 0) + 1, until });
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm < until) await this.ctx.storage.setAlarm(until);
    return true;
  }

  /** Give a place back. */
  async release(name: string): Promise<void> {
    const counter = await this.counter(name);
    if (counter) await this.ctx.storage.put(name, { n: Math.max(counter.n - 1, 0), until: counter.until });
  }

  async forget(name: string): Promise<void> {
    await this.ctx.storage.delete(name);
  }

  /** The places taken in the running window. */
  async taken(name: string): Promise<number> {
    return (await this.counter(name))?.n ?? 0;
  }

  private async counter(name: string): Promise<{ n: number; until: number } | undefined> {
    const counter = await this.ctx.storage.get<{ n: number; until: number }>(name);
    return counter && counter.until > Date.now() ? counter : undefined;
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
