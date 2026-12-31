/**
 * A small LDAP directory in the test process, behind `transport.dial` (the pool cannot listen on a socket): simple bind, search
 * and unbind, enough to answer what src/lib/ldap.ts sends. Like real directories, it takes a bind with no password as an
 * anonymous success.
 */
import { children, integer, numberOf, octets, readTlv, sequence, tlv, type LdapSocket, type Tlv } from '../src/lib/ldap';

export interface Directory {
  /** By DN (or whatever name may bind): the password and the attributes. */
  entries: Record<string, { password: string; attributes?: Record<string, string> }>;
  /** Every bind name and search filter value it was asked, as text. */
  binds: { name: string; password: string }[];
  filters: string[];
  dialled: { host: string; port: number }[];
  closed: number;
  unbound: number;
  /** Instead of answering: 'silent' never does, 'huge' sends more than anybody reads, 'junk' no BER at all. */
  broken?: 'silent' | 'huge' | 'junk';
}

export const directory = (entries: Directory['entries']): Directory => ({
  entries,
  binds: [],
  filters: [],
  dialled: [],
  closed: 0,
  unbound: 0,
});

const text = (v: Uint8Array) => new TextDecoder().decode(v);
const result = (tag: number, code: number) => tlv(tag, integer(code, 0x0a), octets(''), octets(''));

function matches(filter: Tlv, attributes: Record<string, string>, seen: string[]): boolean {
  const parts = () => children(filter.value);
  if (filter.tag === 0xa0) return parts().every((p) => matches(p, attributes, seen));
  if (filter.tag === 0xa1) return parts().some((p) => matches(p, attributes, seen));
  if (filter.tag === 0xa2) return !matches(parts()[0] as Tlv, attributes, seen);
  if (filter.tag === 0x87) return text(filter.value).toLowerCase() === 'objectclass' || text(filter.value) in attributes;
  const [name, value] = parts() as [Tlv, Tlv];
  seen.push(text(value.value));
  return attributes[text(name.value)]?.toLowerCase() === text(value.value).toLowerCase();
}

export function dialer(dir: Directory) {
  return (host: string, port: number): LdapSocket => {
    dir.dialled.push({ host, port });
    const up = new TransformStream<Uint8Array, Uint8Array>();
    const down = new TransformStream<Uint8Array, Uint8Array>();
    const writer = down.writable.getWriter();
    const send = (id: number, op: Uint8Array) => void writer.write(sequence(integer(id), op)).catch(() => undefined);

    const answer = (id: number, op: Tlv) => {
      if (op.tag === 0x42) {
        dir.unbound++;
        return;
      }
      if (dir.broken === 'silent') return;
      if (dir.broken === 'junk') return void writer.write(new TextEncoder().encode('HTTP/1.1 400 Bad Request\r\n\r\n'));
      if (dir.broken === 'huge') {
        // A length far past what is read, and then bytes without end.
        void writer.write(Uint8Array.of(0x30, 0x83, 0xff, 0xff, 0xff));
        return void writer.write(new Uint8Array(512 * 1024)).catch(() => undefined);
      }
      const parts = children(op.value);
      if (op.tag === 0x60) {
        const name = text((parts[1] as Tlv).value);
        const password = text((parts[2] as Tlv).value);
        dir.binds.push({ name, password });
        const ok = password === '' || dir.entries[name]?.password === password;
        send(id, result(0x61, ok ? 0 : 49));
        return;
      }
      const base = text((parts[0] as Tlv).value);
      const scope = numberOf((parts[1] as Tlv).value);
      const wanted = children((parts[7] as Tlv).value).map((a) => text(a.value));
      for (const [dn, entry] of Object.entries(dir.entries)) {
        if (scope === 0 ? dn !== base : !dn.endsWith(base)) continue;
        const attributes = entry.attributes ?? {};
        if (!matches(parts[6] as Tlv, attributes, dir.filters)) continue;
        const list = wanted
          .filter((a) => a in attributes)
          .map((a) => sequence(octets(a.toUpperCase()), tlv(0x31, octets(attributes[a] as string))));
        send(id, tlv(0x64, octets(dn), sequence(...list)));
      }
      send(id, result(0x65, 0));
    };

    void (async () => {
      let buffer = new Uint8Array(0);
      for await (const chunk of up.readable) {
        buffer = Uint8Array.from([...buffer, ...chunk]);
        for (;;) {
          const message = readTlv(buffer);
          if (!message) break;
          buffer = buffer.slice(message.size);
          const [id, op] = children(message.value) as [Tlv, Tlv];
          answer(numberOf(id.value), op);
        }
      }
    })().catch(() => undefined);

    return {
      readable: down.readable,
      writable: up.writable,
      close: async () => {
        dir.closed++;
        await writer.close().catch(() => undefined);
      },
    };
  };
}
