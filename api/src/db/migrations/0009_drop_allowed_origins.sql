-- The origins a product may run passkeys from are CLIENT_ORIGINS (wrangler.jsonc, src/lib/client-config.ts); nothing reads this column any more.
ALTER TABLE clients DROP COLUMN IF EXISTS allowed_origins;
