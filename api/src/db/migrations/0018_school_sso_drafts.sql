-- A school's change to whom its sign-in trusts, waiting for a platform admin (docs/07-admin-roles.md). A table of its own: a school
-- without approved settings has no `school_sso` row. `settings_json` holds the trust fields only; the secret is sealed beside it.
SET LOCAL lock_timeout = '5s';
CREATE TABLE school_sso_drafts (
  school_id            text PRIMARY KEY NOT NULL REFERENCES schools (id),
  settings_json        text NOT NULL,
  client_secret_sealed text,
  -- Never reused, also after a draft was dropped: the approval names the version it was shown.
  version              bigint NOT NULL,
  created_by           text,
  created_at           bigint NOT NULL
);
