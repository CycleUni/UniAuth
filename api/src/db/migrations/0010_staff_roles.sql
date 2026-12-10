-- UniAuth migration 0010 — staff roles (docs/07-admin-roles.md). Time = epoch milliseconds.
-- One grant = one row: a role, optionally limited to a region or a school. `platform_admin` is NOT a row here: it stays the
-- `users.is_platform_admin` flag (the break-glass bootstrap, docs/04-deployment.md §5.2) and is shown as a role by the API.
-- There is deliberately no CHECK on `role`: the catalogue lives in code (services/staff.ts), so adding a role needs no table rebuild
-- (SQLite cannot alter a CHECK). scope_type is a closed set, so it is checked. 'global' rows have scope_value '' (never NULL:
-- SQLite treats NULLs as distinct in UNIQUE, which would allow the same global grant twice).
CREATE TABLE staff_roles (
  id          TEXT PRIMARY KEY NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users (id),
  role        TEXT NOT NULL,
  scope_type  TEXT NOT NULL CHECK (scope_type IN ('global', 'region', 'school')),
  scope_value TEXT NOT NULL DEFAULT '',
  granted_by  TEXT,
  created_at  INTEGER NOT NULL,
  CHECK ((scope_type = 'global' AND scope_value = '') OR (scope_type != 'global' AND scope_value != '')),
  UNIQUE (user_id, role, scope_type, scope_value)
);
CREATE INDEX ix_staff_roles_role ON staff_roles (role);
