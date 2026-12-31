/**
 * The settings of a school whose passwords we can check (docs/18-school-password.md §1). Flat per kind, so the console and the
 * draft comparison see one plain object. All of it is trust: it goes through the draft and a platform administrator's approval.
 */
import * as z from 'zod';

/** What is sent to the school as the account: the whole address, or what stands before the "@". */
const account = z.enum(['address', 'local']);
const fieldName = z.string().regex(/^[\w.-]{1,60}$/);
const dn = z.string().trim().min(1).max(300);

/** Headers that are the request's own: a school's settings may not set them. */
const RESERVED_HEADERS = /^(host|content-length|content-type|transfer-encoding|connection|cookie|accept|upgrade|te|trailer|cf-.*)$/i;
const headerName = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,60}$/)
  .refine((n) => !RESERVED_HEADERS.test(n), 'reserved');

const http = z.object({
  kind: z.literal('http'),
  url: z.string().max(500),
  format: z.enum(['json', 'form']).default('json'),
  accountField: fieldName.default('username'),
  passwordField: fieldName.default('password'),
  extra: z
    .record(fieldName, z.string().max(200))
    .default({})
    .refine((r) => Object.keys(r).length <= 10, 'too many'),
  auth: z.enum(['none', 'bearer', 'header']).default('none'),
  headerName: headerName.nullable().default(null),
  successField: z.string().max(100).nullable().default(null),
  successValue: z.string().max(100).nullable().default(null),
  wrongStatuses: z.array(z.int().min(400).max(499)).min(1).max(10).default([400, 401, 403]),
  account: account.default('address'),
});

/** `grant_type=password` at the token endpoint of the redirect way's own fields. */
const oauth = z.object({ kind: z.literal('oauth'), account: account.default('address') });

const ldap = z.object({
  kind: z.literal('ldap'),
  host: z.string().trim().toLowerCase().max(253),
  port: z.int().min(1).max(65535).default(636),
  /** 'pattern': bind as `pattern`. 'service': bind as `bindDn` (the sealed secret), find the one entry, bind as it. */
  bind: z.enum(['pattern', 'service']),
  pattern: dn.nullable().default(null),
  bindDn: dn.nullable().default(null),
  /** Where the entry is searched: always with 'service'; with a pattern that is no DN, to read the attributes. */
  baseDn: dn.nullable().default(null),
  filter: z.string().trim().max(300).default('(uid={account})'),
  account: account.default('local'),
});

export const passwordSettings = z.discriminatedUnion('kind', [http, oauth, ldap]);
export type PasswordSettings = z.infer<typeof passwordSettings>;
export type HttpSettings = z.infer<typeof http>;
export type LdapSettings = z.infer<typeof ldap>;

/** A bind pattern that is a distinguished name (`uid={account},ou=…`), not a name such as `{account}@domain`. */
export const isDnPattern = (pattern: string): boolean => pattern.includes('=');
