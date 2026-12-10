// WebAuthn (browser JSON helpers: Chrome 129+, Safari 18.4+, Firefox 119+).
// The DOM typings of the JSON helpers are newer than this TypeScript, so they are reached through a local type.
interface JsonCapable {
  parseRequestOptionsFromJSON(o: unknown): PublicKeyCredentialRequestOptions;
  parseCreationOptionsFromJSON(o: unknown): PublicKeyCredentialCreationOptions;
}
const pkc = () => PublicKeyCredential as unknown as JsonCapable;
const toJSON = (cred: Credential | null): unknown => (cred as unknown as { toJSON(): unknown }).toJSON();

export const passkeysSupported = (): boolean =>
  "PublicKeyCredential" in window && typeof (PublicKeyCredential as unknown as Partial<JsonCapable>).parseRequestOptionsFromJSON === "function";

export async function getAssertion(options: unknown): Promise<unknown> {
  const cred = await navigator.credentials.get({ publicKey: pkc().parseRequestOptionsFromJSON(options) });
  return toJSON(cred);
}
export async function createCredential(options: unknown): Promise<unknown> {
  const cred = await navigator.credentials.create({ publicKey: pkc().parseCreationOptionsFromJSON(options) });
  return toJSON(cred);
}
