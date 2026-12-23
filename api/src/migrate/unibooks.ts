/**
 * UniBooks → UniAuth account import (docs/00-concept.md §7). Pure: UniBooks `users` rows in, SQL for UniAuth's database out.
 *   - ids are kept (the products' foreign keys stay valid); password hashes are byte-compatible and kept as they are.
 *   - UniBooks creates an account only after the mailed link (or Google) was followed, so every address counts as confirmed.
 *   - google_id becomes a `google` identity; passkeys are not imported (the RP ID changes), so `passkey_2fa` is switched off
 *     here and the owners are listed to be told to add a passkey again.
 *   - roles, notification and region settings stay in UniBooks; deleted accounts come over anonymised and deleted.
 *   - UniBooks' local ban (is_banned=1, decision C7: that column is dropped by UniBooks migration 0016, so this import must run
 *     BEFORE 0016) becomes a UniAuth `ban` sanction, built the way createSanction builds one: a permanent `account_sanctions` row
 *     (reason code 'other', a fixed generic public note, an internal note that says only where it came from, created_by 'migration', like the staff import;
 *     the old free-text ban_reason is never read or copied), then users.is_active = 0 / lock_reason = 'other' / token_version + 1.
 *     The sanction id is deterministic and inserted ON CONFLICT DO NOTHING, and the users update only runs while that sanction is still in
 *     force, so a re-run neither duplicates it nor re-bans someone staff lifted. No audit row, no event (nobody is signed in yet).
 *   - UniBooks' is_active=0 means "pending registration", "an admin switched it off" or "being deleted", never a platform
 *     lock (docs/08 §C): every imported account is UniAuth-active (except banned ones, see above). A pending registration (inactive, not banned, no password,
 *     no Google, never signed in) comes over unverified and unactivated, which UniAuth treats as an unconfirmed
 *     self-registration and purges after 14 days. A switched-off account is imported active and listed in the report
 *     (productDisabled): UniBooks' own column stays authoritative for denying it locally.
 *     A row retired by an account merge (address merged+<id>@invalid.unibooks) is not an account and is skipped.
 *   - consents are not imported: everyone accepts the layered terms at their next sign-in.
 */
import { nameColumns } from '../lib/names.ts'; // with its extension: scripts/migrate-unibooks.mjs runs this file in plain Node

export interface UniBooksUser {
  id: string;
  email: string;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  password_hash?: string | null;
  avatar_url?: string | null;
  google_id?: string | null;
  passkey_2fa?: number | null;
  is_active?: number | null;
  is_banned?: number | null;
  /** Free text from a moderator: present in `SELECT *` exports, never read or copied. */
  ban_reason?: string | null;
  last_login_at?: string | null;
  email_language?: string | null;
  site_language?: string | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at?: string | null;
}

export interface ImportPlan {
  statements: string[];
  users: number;
  deleted: number;
  googleIdentities: number;
  /** Had passkey two-step in UniBooks: tell them to add a passkey again and switch it back on. */
  passkeyOwners: string[];
  /** Registrations never confirmed in UniBooks: imported unverified, UniAuth purges them if never completed. */
  pending: number;
  /** Switched off in UniBooks (is_active=0, not pending): imported active; UniBooks keeps denying them locally. */
  productDisabled: string[];
  /** is_banned=1 in UniBooks (not deleted): imported with a permanent `ban` sanction and is_active=0 (ids only). */
  bannedConverted: string[];
  /** Rows that are not accounts (merged-away): not imported. */
  skipped: { id: string; reason: string }[];
  errors: string[];
}

/** Fixed texts: the old ban_reason is free text that may hold personal data and is never copied. */
const BAN_PUBLIC_NOTE = 'Your account was banned in UniBooks. That restriction now applies to your whole CycleUni account.';
const BAN_INTERNAL_NOTE = 'imported from UniBooks local ban';

const q = (v: string | number | null): string =>
  v === null ? 'NULL' : typeof v === 'number' ? String(Math.trunc(v)) : `'${v.replace(/'/g, "''")}'`;
const ms = (iso: string | null | undefined, fallback: number): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : fallback;
};
const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

export function buildImport(rows: UniBooksUser[], opts: { now?: number; clientId?: string } = {}): ImportPlan {
  const at = opts.now ?? Date.now();
  const client = opts.clientId ?? 'unibooks';
  const plan: ImportPlan = {
    statements: [],
    users: 0,
    deleted: 0,
    googleIdentities: 0,
    passkeyOwners: [],
    pending: 0,
    productDisabled: [],
    bannedConverted: [],
    skipped: [],
    errors: [],
  };
  const emails = new Set<string>();
  const ids = new Set<string>();

  for (const u of rows) {
    const email = clean(u.email).toLowerCase();
    if (!u.id || ids.has(u.id)) {
      plan.errors.push(`${u.id || '?'}: missing or repeated id`);
      continue;
    }
    ids.add(u.id);
    if (/^merged\+.+@invalid\.unibooks$/.test(email)) {
      plan.skipped.push({ id: u.id, reason: 'retired by an account merge' });
      continue;
    }
    const deleted = u.deleted_at !== null && u.deleted_at !== undefined && u.deleted_at !== '';
    if (!deleted && (email.length < 3 || email.length > 254 || !email.includes('@'))) {
      plan.errors.push(`${u.id}: invalid e-mail`);
      continue;
    }
    if (!deleted && emails.has(email)) {
      plan.errors.push(`${u.id}: e-mail also used by another account`);
      continue;
    }
    const created = ms(u.created_at, at);
    const names = nameColumns({ displayName: clean(u.name), givenName: clean(u.first_name), familyName: clean(u.last_name) });
    const display = names.displayName ?? (email.split('@')[0] || 'User').slice(0, 50);
    const locale = [u.email_language, u.site_language].some((l) => l?.toLowerCase().startsWith('en')) ? 'en' : 'zh-TW';
    const inactive = u.is_active === 0;
    const banned = u.is_banned === 1;
    const pending = !deleted && inactive && !banned && !u.last_login_at && !u.google_id && !u.password_hash;
    const passkeyOn = u.passkey_2fa === 1;
    if (passkeyOn && !deleted) plan.passkeyOwners.push(u.id);

    if (deleted) {
      plan.deleted++;
      plan.statements.push(
        `INSERT INTO users (id, email, display_name, locale, is_active, deleted_at, created_at, updated_at) VALUES (${q(u.id)}, ${q(`deleted-${u.id}@deleted.invalid`)}, 'Deleted user', ${q(locale)}, 0, ${ms(u.deleted_at, at)}, ${created}, ${ms(u.deleted_at, at)});`,
      );
    } else {
      emails.add(email);
      if (pending) plan.pending++;
      else if (inactive) plan.productDisabled.push(u.id);
      const lastLogin = u.last_login_at ? ms(u.last_login_at, created) : null;
      plan.statements.push(
        `INSERT INTO users (id, email, email_verified_at, password_hash, display_name, given_name, family_name, avatar_url, locale, is_active, activated_at, last_login_at, created_at, updated_at) VALUES (${q(u.id)}, ${q(email)}, ${pending ? 'NULL' : created}, ${q(u.password_hash || null)}, ${q(display)}, ${q(names.givenName)}, ${q(names.familyName)}, ${q(u.avatar_url?.startsWith('https://') ? u.avatar_url : null)}, ${q(locale)}, 1, ${pending ? 'NULL' : created}, ${lastLogin === null ? 'NULL' : lastLogin}, ${created}, ${ms(u.updated_at, created)});`,
      );
      if (banned) {
        plan.bannedConverted.push(u.id);
        const sid = `import-ban-${u.id}`;
        // Same two writes createSanction batches (standing_version goes up by the insert trigger and by the is_active trigger).
        plan.statements.push(
          `INSERT INTO account_sanctions (id, user_id, kind, reason_code, public_note, internal_note, starts_at, expires_at, created_by, created_at) VALUES (${q(sid)}, ${q(u.id)}, 'ban', 'other', ${q(BAN_PUBLIC_NOTE)}, ${q(BAN_INTERNAL_NOTE)}, ${Math.trunc(at)}, NULL, 'migration', ${Math.trunc(at)}) ON CONFLICT DO NOTHING;`,
          `UPDATE users SET is_active = 0, lock_reason = 'other', token_version = token_version + 1, updated_at = ${Math.trunc(at)} WHERE id = ${q(u.id)} AND is_active = 1 AND EXISTS (SELECT 1 FROM account_sanctions WHERE id = ${q(sid)} AND lifted_at IS NULL);`,
        );
      }
      if (u.google_id) {
        plan.googleIdentities++;
        plan.statements.push(
          `INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at, last_used_at) VALUES ('google', ${q(u.google_id)}, ${q(u.id)}, ${q(email)}, 1, ${created}, ${lastLogin === null ? 'NULL' : lastLogin});`,
        );
      }
    }
    plan.users++;
    plan.statements.push(
      `INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (${q(u.id)}, ${q(client)}, ${created}, ${ms(u.last_login_at, created)});`,
    );
  }
  return plan;
}
