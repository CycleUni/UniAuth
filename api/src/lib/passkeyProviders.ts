import type { Env } from '../env';
import list from './passkey-providers.json';

/**
 * Which password manager, device or security key made a passkey, by its AAGUID. The list is bundled (about 40 KB, 15 KB compressed, in a
 * 1 MB Worker) rather than read from the static assets: no assets binding, no subrequest on a cold isolate, no way to fail. The icons
 * are static files (web/public/account/passkey-icons). Both are written by scripts/sync-passkey-icons.mjs.
 */
const providers = new Map(Object.entries(list as Record<string, string[]>));

export interface PasskeyProvider {
  provider: string | null;
  /** Absolute, since the products show them on their own origins. */
  iconLight: string | null;
  iconDark: string | null;
}

/** All null for a missing, all-zero (the authenticator does not say) or unknown AAGUID. */
export function providerOf(env: Env, aaguid: string | null | undefined): PasskeyProvider {
  const [name, light, dark = light] = providers.get(aaguid?.toLowerCase() ?? '') ?? [];
  const url = (file: string | undefined) => (file ? `${env.SITE_ORIGIN}/account/passkey-icons/${file}` : null);
  return { provider: name ?? null, iconLight: url(light), iconDark: url(dark) };
}
