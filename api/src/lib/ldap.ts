/**
 * Just enough LDAPv3 (RFC 4511) to check a school password: simple bind, one search, unbind, over TLS from the first byte (no
 * plain LDAP, so nothing to downgrade). The server is a school's, not ours: the answer is bounded in size and time, the BER
 * reader trusts no length, and nothing it sends is put into an error.
 */
import { connect } from 'cloudflare:sockets';

const MAX_ANSWER_BYTES = 256 * 1024;

/** Anything that is not an answer: unreachable, a broken or oversized answer, too slow. Carries no server text. */
export class LdapError extends Error {}

export const RESULT = { success: 0, noSuchObject: 32, invalidCredentials: 49 } as const;

// ── BER ──

export interface Tlv {
  tag: number;
  value: Uint8Array;
}

const utf8 = new TextEncoder();

export function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((n, p) => n + p.length, 0);
  const head = [tag];
  if (length < 0x80) head.push(length);
  else {
    const digits: number[] = [];
    for (let n = length; n > 0; n = Math.floor(n / 256)) digits.unshift(n % 256);
    head.push(0x80 | digits.length, ...digits);
  }
  const out = new Uint8Array(head.length + length);
  out.set(head);
  let at = head.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A non-negative INTEGER (or ENUMERATED with another tag). */
export function integer(n: number, tag = 0x02): Uint8Array {
  const digits: number[] = [];
  do {
    digits.unshift(n % 256);
    n = Math.floor(n / 256);
  } while (n > 0);
  if ((digits[0] as number) & 0x80) digits.unshift(0);
  return tlv(tag, Uint8Array.from(digits));
}

export const octets = (s: string | Uint8Array, tag = 0x04): Uint8Array => tlv(tag, typeof s === 'string' ? utf8.encode(s) : s);
export const sequence = (...parts: Uint8Array[]) => tlv(0x30, ...parts);

/**
 * The element that starts `bytes`, and how many bytes it takes; undefined while it is not all there. Only definite lengths of at
 * most three bytes and one-byte tags, which is all LDAP uses; anything else is refused.
 */
export function readTlv(bytes: Uint8Array): (Tlv & { size: number }) | undefined {
  if (bytes.length < 2) return undefined;
  const tag = bytes[0] as number;
  if ((tag & 0x1f) === 0x1f) throw new LdapError('bad tag');
  let length = bytes[1] as number;
  let head = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 3) throw new LdapError('bad length');
    if (bytes.length < 2 + count) return undefined;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + (bytes[2 + i] as number);
    head += count;
  }
  if (length > MAX_ANSWER_BYTES) throw new LdapError('answer too large');
  if (bytes.length < head + length) return undefined;
  return { tag, value: bytes.subarray(head, head + length), size: head + length };
}

/** The elements inside a constructed one; they must fill it exactly. */
export function children(value: Uint8Array): Tlv[] {
  const out: Tlv[] = [];
  let at = 0;
  while (at < value.length) {
    const item = readTlv(value.subarray(at));
    if (!item) throw new LdapError('truncated');
    out.push({ tag: item.tag, value: item.value });
    at += item.size;
  }
  return out;
}

export const numberOf = (v: Uint8Array): number => v.reduce((n, b) => n * 256 + b, 0);

// ── names and filters ──

/** An attribute value inside a distinguished name (RFC 4514 §2.4). */
export function escapeDn(value: string): string {
  return value
    .replace(/[\\"+,;<>=]/g, '\\$&')
    .replaceAll('\0', '\\00')
    .replace(/^[ #]/, '\\$&')
    .replace(/ $/, '\\ ');
}

/** An assertion value inside a search filter (RFC 4515 §3). */
export const escapeFilter = (value: string): string =>
  // eslint-disable-next-line no-control-regex
  value.replace(/[\\*()\u0000]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

/**
 * A string filter as BER: and, or, not, equality and presence (`(attr=*)`), which is what finding one person takes. Substrings and
 * ordering are refused. Throws LdapError on anything else.
 */
export function encodeFilter(filter: string): Uint8Array {
  let at = 0;
  const bad = () => new LdapError('bad filter');
  const expect = (c: string) => {
    if (filter[at++] !== c) throw bad();
  };
  const one = (depth: number): Uint8Array => {
    if (depth > 5) throw bad();
    expect('(');
    const op = filter[at];
    let out: Uint8Array;
    if (op === '&' || op === '|') {
      at++;
      const parts: Uint8Array[] = [];
      while (filter[at] === '(') parts.push(one(depth + 1));
      if (parts.length === 0) throw bad();
      out = tlv(op === '&' ? 0xa0 : 0xa1, ...parts);
    } else if (op === '!') {
      at++;
      out = tlv(0xa2, one(depth + 1));
    } else {
      const equals = filter.indexOf('=', at);
      const attribute = filter.slice(at, equals);
      if (equals < 0 || !/^[A-Za-z0-9][A-Za-z0-9.;-]*$/.test(attribute)) throw bad();
      const end = filter.indexOf(')', equals);
      if (end < 0) throw bad();
      const raw = filter.slice(equals + 1, end);
      at = end;
      if (raw === '*') out = octets(attribute, 0x87);
      else {
        if (/[*(]/.test(raw) || /\\(?![0-9a-fA-F]{2})/.test(raw)) throw bad();
        const bytes: number[] = [];
        for (const m of raw.matchAll(/\\([0-9a-fA-F]{2})|([^\\]+)/g))
          if (m[1]) bytes.push(parseInt(m[1], 16));
          else bytes.push(...utf8.encode(m[2]));
        out = tlv(0xa3, octets(attribute), octets(Uint8Array.from(bytes)));
      }
    }
    expect(')');
    return out;
  };
  const out = one(0);
  if (at !== filter.length) throw bad();
  return out;
}

// ── the connection ──

export interface LdapSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}

/** The one place a socket is opened, so that tests can put a server of their own behind it. */
export const transport = {
  dial: (hostname: string, port: number): LdapSocket => connect({ hostname, port }, { secureTransport: 'on', allowHalfOpen: false }),
};

export interface Entry {
  dn: string;
  /** By lower-cased attribute name, the first value of each. */
  attributes: Map<string, string>;
}

/** A value as text; bytes that are no text (objectGUID) as hex. */
function textOf(value: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    return [...value].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
}

export interface LdapSession {
  /** The result code. The caller must never pass an empty password: servers answer that as an anonymous "success". */
  bind(dn: string, password: string): Promise<number>;
  search(input: {
    base: string;
    scope: 'base' | 'subtree';
    filter: string;
    attributes: string[];
  }): Promise<{ code: number; entries: Entry[] }>;
}

function sessionOf(socket: LdapSocket): LdapSession & { unbind(): Promise<void> } {
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  let buffer = new Uint8Array(0);
  let received = 0;
  let id = 0;

  const send = (op: Uint8Array) => writer.write(sequence(integer(++id), op));
  /** The next answer to the message just sent. */
  async function next(): Promise<Tlv> {
    for (;;) {
      const message = readTlv(buffer);
      if (message) {
        buffer = buffer.slice(message.size);
        const [messageId, op] = children(message.value);
        // Another id is unasked (message 0: "I am closing the connection").
        if (message.tag !== 0x30 || !messageId || !op || numberOf(messageId.value) !== id) throw new LdapError('unexpected answer');
        return op;
      }
      const { value, done } = await reader.read();
      if (done) throw new LdapError('connection closed');
      received += value.byteLength;
      if (received > MAX_ANSWER_BYTES) throw new LdapError('answer too large');
      const joined = new Uint8Array(buffer.length + value.byteLength);
      joined.set(buffer);
      joined.set(value, buffer.length);
      buffer = joined;
    }
  }
  const resultCode = (op: Tlv): number => {
    const code = children(op.value)[0];
    if (code?.tag !== 0x0a) throw new LdapError('no result code');
    return numberOf(code.value);
  };

  return {
    async bind(dn, password) {
      if (password === '') throw new LdapError('empty password');
      await send(tlv(0x60, integer(3), octets(dn), octets(password, 0x80)));
      const op = await next();
      if (op.tag !== 0x61) throw new LdapError('unexpected answer');
      return resultCode(op);
    },
    async search({ base, scope, filter, attributes }) {
      await send(
        tlv(
          0x63,
          octets(base),
          integer(scope === 'base' ? 0 : 2, 0x0a),
          integer(0, 0x0a), // never dereference aliases
          integer(2), // one entry is wanted; two tell that the filter is not exact
          integer(5),
          tlv(0x01, Uint8Array.of(0)),
          encodeFilter(filter),
          sequence(...(attributes.length ? attributes : ['1.1']).map((a) => octets(a))),
        ),
      );
      const entries: Entry[] = [];
      for (;;) {
        const op = await next();
        if (op.tag === 0x65) return { code: resultCode(op), entries };
        if (op.tag === 0x73) continue; // a referral is not followed
        if (op.tag !== 0x64) throw new LdapError('unexpected answer');
        const [name, list] = children(op.value);
        if (!name || !list) throw new LdapError('bad entry');
        const found = new Map<string, string>();
        for (const attribute of children(list.value)) {
          const [type, values] = children(attribute.value);
          const first = values && children(values.value)[0];
          if (type && first) found.set(textOf(type.value).toLowerCase(), textOf(first.value));
        }
        entries.push({ dn: textOf(name.value), attributes: found });
      }
    },
    unbind: () => send(tlv(0x42)),
  };
}

/** Connect, run `work`, unbind and close whatever happened. Every failure to get an answer is an `LdapError`. */
export async function withLdap<T>(host: string, port: number, timeoutMs: number, work: (session: LdapSession) => Promise<T>): Promise<T> {
  let socket: LdapSocket | undefined;
  let session: ReturnType<typeof sessionOf> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    socket = transport.dial(host, port);
    session = sessionOf(socket);
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new LdapError('timed out'));
      }, timeoutMs);
    });
    return await Promise.race([work(session), late]);
  } catch (e) {
    // The runtime's own message may name the peer; none is passed on.
    throw e instanceof LdapError ? e : new LdapError('connection failed');
  } finally {
    clearTimeout(timer);
    session?.unbind().catch(() => undefined);
    socket?.close().catch(() => undefined);
  }
}
