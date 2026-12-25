/**
 * Runs once before the Workers pool starts. The database setup is a plain Node script (test/setup-db.mjs): the plugin resolves imports
 * in this file with the Workers conditions, under which `postgres` is its Workers build (no TCP in Node).
 */
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { TestProject } from 'vitest/node';
import { TEST_DATABASE_URL } from './pg-url.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    /** A way to the test database that counts network round trips: `url` to connect to, `taken` to read the count and start again. */
    flights: { url: string; taken: string };
  }
}

export default async function setup(project: TestProject): Promise<() => void> {
  execFileSync(process.execPath, ['test/setup-db.mjs'], { stdio: 'inherit' });
  const { provided, close } = await flightCounter();
  project.provide('flights', provided);
  return close;
}

/** Client bytes that follow server bytes begin a new flight. A few ms of delay each way keeps what is sent together in one. */
async function flightCounter() {
  const DELAY_MS = 5;
  const target = new URL(TEST_DATABASE_URL);
  let flights = 0;
  const proxy = net.createServer((client) => {
    const server = net.connect(Number(target.port || 5432), target.hostname);
    let answered = true;
    client.on('data', (bytes) => {
      if (answered) flights += 1;
      answered = false;
      setTimeout(() => server.writable && server.write(bytes), DELAY_MS);
    });
    server.on('data', (bytes) =>
      setTimeout(() => {
        answered = true;
        if (client.writable) client.write(bytes);
      }, DELAY_MS),
    );
    for (const [one, other] of [
      [client, server],
      [server, client],
    ] as const) {
      one.on('error', () => other.destroy());
      one.on('close', () => setTimeout(() => other.destroy(), DELAY_MS * 4));
    }
  });
  const control = http.createServer((_, res) => {
    res.end(String(flights));
    flights = 0;
  });
  const port = async (server: net.Server) => {
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    return (server.address() as AddressInfo).port;
  };
  const via = new URL(TEST_DATABASE_URL);
  via.hostname = '127.0.0.1';
  via.port = String(await port(proxy));
  const provided = { url: via.href, taken: `http://127.0.0.1:${await port(control)}/` };
  const close = () => {
    proxy.close();
    control.close();
  };
  return { provided, close };
}
