/** The LDAP client (src/lib/ldap.ts): the bytes it sends and reads, its escaping, and its limits. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeFilter, escapeDn, escapeFilter, LdapError, readTlv, transport, withLdap, type LdapSocket } from '../src/lib/ldap';
import { dialer, directory } from './ldap-server';

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => {
  const digits = s.replace(/\s/g, '');
  return Uint8Array.from({ length: digits.length / 2 }, (_, i) => parseInt(digits.slice(i * 2, i * 2 + 2), 16));
};

/** A server that says exactly the recorded bytes, one chunk after each message it gets. */
function recorded(...answers: string[]) {
  const sent: string[] = [];
  let out: ReadableStreamDefaultController<Uint8Array>;
  const socket: LdapSocket = {
    readable: new ReadableStream<Uint8Array>({
      start: (c) => {
        out = c;
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write(chunk: Uint8Array) {
        sent.push(hex(chunk));
        const answer = answers.shift();
        if (answer) out.enqueue(unhex(answer));
      },
    }),
    close: () => Promise.resolve(),
  };
  vi.spyOn(transport, 'dial').mockReturnValue(socket);
  return sent;
}
const session = <T>(work: Parameters<typeof withLdap<T>>[3], ms = 1000) => withLdap('ldap.school.test', 636, ms, work);

afterEach(() => vi.restoreAllMocks());

describe('the bytes', () => {
  it('binds, reads the result and unbinds (RFC 4511 §4.2)', async () => {
    const sent = recorded('300c 020101 6107 0a0100 0400 0400');
    expect(await session((s) => s.bind('uid=a,dc=x', 'pw'))).toBe(0);
    // message 1: bindRequest, version 3, the name, simple authentication; then message 2: unbindRequest.
    expect(sent).toEqual(['3018020101601302010304 0a7569643d612c64633d7880027077'.replace(' ', ''), '30050201024200']);
  });

  it('reads an invalid-credentials answer that arrives in pieces', async () => {
    recorded('300c 0201');
    let out: ReadableStreamDefaultController<Uint8Array>;
    vi.spyOn(transport, 'dial').mockReturnValue({
      readable: new ReadableStream<Uint8Array>({
        start: (c) => {
          out = c;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write() {
          for (const piece of ['30', '0c020101 6107', '0a0131 0400', '0400']) out.enqueue(unhex(piece));
        },
      }),
      close: () => Promise.resolve(),
    });
    expect(await session((s) => s.bind('uid=a,dc=x', 'wrong'))).toBe(49);
  });

  it('encodes a filter', () => {
    expect(hex(encodeFilter('(uid=a)'))).toBe('a308040375696404 0161'.replace(' ', ''));
    expect(hex(encodeFilter('(&(uid=a)(!(mail=*)))'))).toBe('a012a308040375696404 0161a20687046d61696c'.replace(' ', ''));
    for (const bad of ['uid=a', '(uid=a', '(uid=a)x', '(uid=a*)', '(uid>=1)', '(&)', '(u d=a)', '(uid=\\zz)'])
      expect(() => encodeFilter(bad), bad).toThrow(LdapError);
  });

  it('refuses what is no answer: another message id, no result, an indefinite or huge length', async () => {
    for (const answer of [
      '300c 020107 6107 0a0100 0400 0400',
      '3005 020101 6100',
      '3080 020101 0000',
      '3083 ffffff 020101',
      '485454502f312e31',
    ]) {
      recorded(answer);
      await expect(
        session((s) => s.bind('uid=a', 'pw'), 200),
        answer,
      ).rejects.toThrow(LdapError);
    }
    expect(() => readTlv(Uint8Array.of(0x1f, 0x00))).toThrow(LdapError);
  });
});

describe('escaping', () => {
  it('keeps a value one value of a distinguished name (RFC 4514)', () => {
    expect(escapeDn('a,ou=admins+x"<>;\\')).toBe('a\\,ou\\=admins\\+x\\"\\<\\>\\;\\\\');
    expect(escapeDn('#a ')).toBe('\\#a\\ ');
    expect(escapeDn(' a\0')).toBe('\\ a\\00');
  });

  it('keeps a value one value of a filter (RFC 4515), byte for byte', () => {
    expect(escapeFilter('*)(uid=*\\\0')).toBe('\\2a\\29\\28uid=\\2a\\5c\\00');
    const value = '*)(|(uid=*';
    expect(hex(encodeFilter(`(uid=${escapeFilter(value)})`))).toContain(hex(new TextEncoder().encode(value)));
  });
});

describe('the connection', () => {
  const dir = () => directory({ 'uid=a,dc=x': { password: 'pw' } });

  it('is closed after use, and after a failure', async () => {
    const d = dir();
    vi.spyOn(transport, 'dial').mockImplementation(dialer(d));
    expect(await session((s) => s.bind('uid=a,dc=x', 'pw'))).toBe(0);
    await expect(
      session(() => {
        throw new Error('boom: uid=a');
      }),
    ).rejects.toThrow('connection failed');
    await vi.waitFor(() => {
      expect(d).toMatchObject({ closed: 2 });
    });
  });

  it('never binds with an empty password', async () => {
    const d = dir();
    vi.spyOn(transport, 'dial').mockImplementation(dialer(d));
    await expect(session((s) => s.bind('uid=a,dc=x', ''))).rejects.toThrow(LdapError);
    expect(d.binds).toEqual([]);
  });

  it('gives up on a silent, an oversized and a babbling server', async () => {
    for (const broken of ['silent', 'huge', 'junk'] as const) {
      const d = { ...dir(), broken };
      vi.spyOn(transport, 'dial').mockImplementation(dialer(d));
      await expect(
        session((s) => s.bind('uid=a,dc=x', 'pw'), 200),
        broken,
      ).rejects.toThrow(LdapError);
      expect(d.closed).toBe(1);
    }
  });
});
