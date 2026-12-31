-- Sign-in with the school's account and password in our own form (docs/18-school-password.md). `way` says which way a school's
-- settings work; `password_json` holds the password way's own fields (lib/school-password-settings.ts). The redirect way's columns
-- stay NOT NULL and hold '' where a password way has no use for them.
SET LOCAL lock_timeout = '5s';
ALTER TABLE school_sso ADD COLUMN way text NOT NULL DEFAULT 'redirect';
ALTER TABLE school_sso ADD COLUMN password_json text;
-- The account name a school identity was last checked with (a login name, not a secret): "confirm it's you" sends the same one.
ALTER TABLE user_identities ADD COLUMN school_account text;
