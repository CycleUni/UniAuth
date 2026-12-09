/** UUID v7 (48-bit ms timestamp + random): sortable by creation time, used for new users and events. */
export function uuidv7(at: number = Date.now()): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[0] = (at / 2 ** 40) & 0xff;
  bytes[1] = (at / 2 ** 32) & 0xff;
  bytes[2] = (at / 2 ** 24) & 0xff;
  bytes[3] = (at / 2 ** 16) & 0xff;
  bytes[4] = (at / 2 ** 8) & 0xff;
  bytes[5] = at & 0xff;
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
