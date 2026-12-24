-- What a product may do is deploy configuration now (wrangler.jsonc: CLIENT_REDIRECT_URIS, CLIENT_GOOGLE_AUDIENCES, CLIENT_APPLE_AUDIENCES,
-- CLIENTS_OFF; src/lib/client-config.ts); nothing reads these columns any more.
ALTER TABLE clients
  DROP COLUMN IF EXISTS redirect_uris,
  DROP COLUMN IF EXISTS google_audiences,
  DROP COLUMN IF EXISTS apple_audiences,
  DROP COLUMN IF EXISTS is_active;
