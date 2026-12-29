import { DurableObject } from 'cloudflare:workers';

/**
 * Single-use, short-lived values (authorization codes, WebAuthn challenges): `put` stores with a TTL,
 * `take` returns the value once and deletes it atomically (a Durable Object runs requests one at a time).
 * Address it by `idFromName(hash(key))` so each key lives in its own object.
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

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
