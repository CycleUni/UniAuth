// The test accounts of the staging database (scripts/staging.mjs reset): the people UniCou's staging seed has, with the same ids, since
// a UniCou user has the id of the CycleUni account (UniCou api/scripts/seed-accounts.mjs: change them in both).
import { pbkdf2Sync, randomBytes } from 'node:crypto';

/** [e-mail, name, platform admin] */
export const ACCOUNTS = [
  ['admin@unicou.test', '管理員', 1],
  ['school@unicou.test', '校務人員', 0],
  ['teacher@unicou.test', '王老師', 0],
  ['pending@unicou.test', '待審老師', 0],
  ['student@unicou.test', '林同學', 0],
];
export const STAGING_IDS = ACCOUNTS.map((_, i) => `019b0000-0000-7000-8000-00000000000${i + 1}`);

/** Same format as src/lib/crypto.ts hashPassword (test/staging.test.ts holds the two together). */
export function hashPassword(password) {
  const salt = randomBytes(11).toString('hex');
  return `pbkdf2_sha256$100000$${salt}$${pbkdf2Sync(password, salt, 100_000, 32, 'sha256').toString('base64')}`;
}

/** @param {import('postgres').Sql} sql */
export async function seedAccounts(sql, password) {
  if (!password || password.length < 16) throw new Error('staging: STAGING_PASSWORD needs at least 16 characters (.dev.vars.staging)');
  const t = Date.now();
  const hash = hashPassword(password);
  for (const [i, [email, name, admin]] of ACCOUNTS.entries()) {
    const id = STAGING_IDS[i];
    await sql`INSERT INTO users (id, email, email_verified_at, password_hash, display_name, is_platform_admin, activated_at, created_at, updated_at)
      VALUES (${id}, ${email}, ${t}, ${hash}, ${name}, ${admin}, ${t}, ${t}, ${t})`;
    // The versions in force, as the migrations have them.
    await sql`INSERT INTO user_consents (user_id, document, version, accepted_at)
      SELECT ${id}, substr(key, 7), value, ${t} FROM platform_settings WHERE key IN ('terms.cycleuni', 'terms.unicou')`;
  }
}
