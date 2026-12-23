// WebAuthn. The browser JSON helpers (Chrome 129+, Safari 18.4+, Firefox 119+) are used when present;
// older browsers with WebAuthn but no JSON helpers (e.g. Firefox < 119) get the same conversion by hand,
// so a forced-passkey step is not a dead end there. The DOM typings of the JSON helpers are newer than
// this TypeScript, so they are reached through a local type.
interface JsonCapable {
  parseRequestOptionsFromJSON(o: unknown): PublicKeyCredentialRequestOptions;
  parseCreationOptionsFromJSON(o: unknown): PublicKeyCredentialCreationOptions;
}
const pkc = () => PublicKeyCredential as unknown as JsonCapable;
const hasJsonHelpers = (): boolean =>
  typeof (PublicKeyCredential as unknown as Partial<JsonCapable>).parseRequestOptionsFromJSON === "function";

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj => (typeof v === "object" && v !== null ? (v as Obj) : {});

function b64urlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function bytesToB64url(bytes: ArrayBuffer | null | undefined): string {
  if (!bytes) return "";
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const descriptors = (v: unknown): PublicKeyCredentialDescriptor[] | undefined =>
  Array.isArray(v)
    ? v.map((d) => {
        const o = asObj(d);
        return {
          type: "public-key" as const,
          id: b64urlToBytes(String(o.id)),
          ...(Array.isArray(o.transports) ? { transports: o.transports as AuthenticatorTransport[] } : {}),
        };
      })
    : undefined;

function requestOptions(o: unknown): PublicKeyCredentialRequestOptions {
  const v = asObj(o);
  return {
    challenge: b64urlToBytes(String(v.challenge)),
    ...(typeof v.rpId === "string" ? { rpId: v.rpId } : {}),
    ...(typeof v.timeout === "number" ? { timeout: v.timeout } : {}),
    ...(typeof v.userVerification === "string"
      ? { userVerification: v.userVerification as UserVerificationRequirement }
      : {}),
    ...(descriptors(v.allowCredentials) ? { allowCredentials: descriptors(v.allowCredentials) } : {}),
  };
}
function creationOptions(o: unknown): PublicKeyCredentialCreationOptions {
  const v = asObj(o);
  const user = asObj(v.user);
  const rp = asObj(v.rp);
  return {
    challenge: b64urlToBytes(String(v.challenge)),
    rp: {
      name: String(rp.name ?? ""),
      ...(typeof rp.id === "string" ? { id: rp.id } : {}),
    },
    user: {
      id: b64urlToBytes(String(user.id)),
      name: String(user.name ?? ""),
      displayName: String(user.displayName ?? ""),
    },
    pubKeyCredParams: (Array.isArray(v.pubKeyCredParams) ? v.pubKeyCredParams : []) as PublicKeyCredentialParameters[],
    ...(typeof v.timeout === "number" ? { timeout: v.timeout } : {}),
    ...(typeof v.attestation === "string" ? { attestation: v.attestation as AttestationConveyancePreference } : {}),
    ...(v.authenticatorSelection ? { authenticatorSelection: v.authenticatorSelection as AuthenticatorSelectionCriteria } : {}),
    ...(descriptors(v.excludeCredentials) ? { excludeCredentials: descriptors(v.excludeCredentials) } : {}),
  };
}

/** The JSON shape the API's zod schemas accept (what cred.toJSON() would have produced). */
function credentialToJson(cred: Credential | null): unknown {
  const c = cred as PublicKeyCredential | null;
  if (!c) return null;
  const r = c.response as AuthenticatorAssertionResponse & AuthenticatorAttestationResponse;
  const base = {
    id: c.id,
    rawId: bytesToB64url(c.rawId),
    type: c.type,
    clientExtensionResults: c.getClientExtensionResults(),
    ...(c.authenticatorAttachment ? { authenticatorAttachment: c.authenticatorAttachment } : {}),
  };
  if ("attestationObject" in r && r.attestationObject) {
    const transports = typeof r.getTransports === "function" ? r.getTransports() : undefined;
    return {
      ...base,
      response: {
        clientDataJSON: bytesToB64url(r.clientDataJSON),
        attestationObject: bytesToB64url(r.attestationObject),
        ...(transports?.length ? { transports } : {}),
      },
    };
  }
  return {
    ...base,
    response: {
      clientDataJSON: bytesToB64url(r.clientDataJSON),
      authenticatorData: bytesToB64url(r.authenticatorData),
      signature: bytesToB64url(r.signature),
      ...(r.userHandle ? { userHandle: bytesToB64url(r.userHandle) } : {}),
    },
  };
}
const toJSON = (cred: Credential | null): unknown =>
  hasJsonHelpers() ? (cred as unknown as { toJSON(): unknown }).toJSON() : credentialToJson(cred);

export const passkeysSupported = (): boolean =>
  "PublicKeyCredential" in window && typeof navigator.credentials?.get === "function";

/** Whether the browser can offer passkeys in a field's suggestions (`getAssertion` with `suggest`). */
export async function suggestsPasskeys(): Promise<boolean> {
  try {
    return passkeysSupported() && (await PublicKeyCredential.isConditionalMediationAvailable?.()) === true;
  } catch {
    return false;
  }
}

/** `suggest`: no window; the passkeys stand in the suggestions of the field with `autocomplete="webauthn"` until this signal ends it. */
export async function getAssertion(options: unknown, suggest?: AbortSignal): Promise<unknown> {
  const publicKey = hasJsonHelpers() ? pkc().parseRequestOptionsFromJSON(options) : requestOptions(options);
  return toJSON(await navigator.credentials.get({ publicKey, ...(suggest ? { mediation: "conditional", signal: suggest } : {}) }));
}
export async function createCredential(options: unknown): Promise<unknown> {
  const publicKey = hasJsonHelpers() ? pkc().parseCreationOptionsFromJSON(options) : creationOptions(options);
  return toJSON(await navigator.credentials.create({ publicKey }));
}

/** The person closed or cancelled the browser's passkey prompt (or it timed out): not an error, they can simply try again. */
export const isCancelled = (e: unknown): boolean =>
  typeof DOMException !== "undefined" && e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "AbortError");
