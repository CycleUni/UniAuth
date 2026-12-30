// The providers the sign-in form knows. A preset only fills fields in the browser; the endpoints then come from discovery
// (POST /admin/schools/:id/sso/discover). Another provider is one more row here and its label in the dictionaries.
export interface Preset {
  id: string;
  /** Dictionary key of the name in the list. */
  key: string;
  /** The issuer; "{tenant}" is replaced by what the school enters. "": the school enters the issuer. null: no discovery. */
  issuer: string | null;
}

export const PRESETS: Preset[] = [
  { id: "google", key: "ssoProviderGoogle", issuer: "https://accounts.google.com" },
  { id: "entra", key: "ssoProviderEntra", issuer: "https://login.microsoftonline.com/{tenant}/v2.0" },
  { id: "oidc", key: "ssoProviderOidc", issuer: "" },
  { id: "custom", key: "ssoProviderCustom", issuer: null },
];

export const presetById = (id: string): Preset => PRESETS.find((p) => p.id === id) ?? PRESETS[PRESETS.length - 1]!;

/** The issuer a preset stands for; "" while the tenant it needs is missing, undefined when the school types the issuer itself. */
export function presetIssuer(preset: Preset, tenant: string): string | undefined {
  if (!preset.issuer) return undefined;
  const t = tenant.trim();
  return preset.issuer.includes("{tenant}") ? (t ? preset.issuer.replace("{tenant}", encodeURIComponent(t)) : "") : preset.issuer;
}

/** The preset stored settings came from, and the tenant in their issuer. Nothing stored yet: the first row. */
export function presetOf(issuer: string | null, hasEndpoints: boolean): { id: string; tenant: string } {
  if (!issuer) return { id: hasEndpoints ? "custom" : PRESETS[0]!.id, tenant: "" };
  for (const p of PRESETS) {
    if (!p.issuer) continue;
    const [head, tail] = p.issuer.split("{tenant}");
    if (tail === undefined) {
      if (issuer === p.issuer) return { id: p.id, tenant: "" };
    } else if (issuer.startsWith(head!) && issuer.endsWith(tail)) {
      const tenant = issuer.slice(head!.length, issuer.length - tail.length);
      if (tenant && !tenant.includes("/")) return { id: p.id, tenant: decodeURIComponent(tenant) };
    }
  }
  return { id: "oidc", tenant: "" };
}
