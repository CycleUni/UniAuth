/**
 * RPC surface for the products (docs/02-rpc-api.md §2–3). Each product binds to its own entrypoint class, so the
 * client identity is fixed by the binding and cannot be claimed by the caller:
 *   "services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }]
 *
 * Skeleton: only `ping` exists. Methods are added here as thin wrappers over src/services/*.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from '../env';
import { ok, type Result } from '../lib/errors';
import type { ClientId } from './types';

abstract class ClientRpc extends WorkerEntrypoint<Env> {
  abstract readonly clientId: ClientId;

  /** Connectivity check; returns the identity this binding resolved to. */
  ping(): Result<{ client: ClientId; env: Env['ENVIRONMENT'] }> {
    return ok({ client: this.clientId, env: this.env.ENVIRONMENT });
  }
}

export class UniBooksClient extends ClientRpc {
  readonly clientId = 'unibooks';
}

export class UniCouClient extends ClientRpc {
  readonly clientId = 'unicou';
}
