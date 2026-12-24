/**
 * Runs once before the Workers pool starts. The database setup is a plain Node script (test/setup-db.mjs): the plugin resolves imports
 * in this file with the Workers conditions, under which `postgres` is its Workers build (no TCP in Node).
 */
import { execFileSync } from 'node:child_process';

export default function setup(): void {
  execFileSync(process.execPath, ['test/setup-db.mjs'], { stdio: 'inherit' });
}
