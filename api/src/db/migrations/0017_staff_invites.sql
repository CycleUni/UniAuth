-- Invitations to administer a school (docs/07-admin-roles.md). Only the token's hash is kept. The two account ids are not foreign keys:
-- an invitation must never stop an account from being deleted.
SET LOCAL lock_timeout = '5s';
CREATE TABLE staff_invites (
  id          text PRIMARY KEY NOT NULL,
  email       text NOT NULL,
  role        text NOT NULL,
  school_id   text NOT NULL REFERENCES schools (id),
  token_hash  text NOT NULL,
  invited_by  text,
  created_at  bigint NOT NULL,
  sent_at     bigint NOT NULL,
  expires_at  bigint NOT NULL,
  accepted_at bigint,
  accepted_by text
);
-- One open invitation per address, school and role: sending again replaces the token and the time.
CREATE UNIQUE INDEX ux_staff_invites_open ON staff_invites (email, school_id, role) WHERE accepted_at IS NULL;
CREATE INDEX ix_staff_invites_school ON staff_invites (school_id) WHERE accepted_at IS NULL;
