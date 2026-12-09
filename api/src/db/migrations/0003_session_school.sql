-- UniAuth migration 0003 — what a school sign-in tells the products (docs/00-concept.md §5.2): the school, the student number
-- and the affiliation travel with the UniAuth session into the authorization code, and from there into the products' `ctx`.
ALTER TABLE auth_sessions ADD COLUMN school_id TEXT;
ALTER TABLE auth_sessions ADD COLUMN student_no TEXT;
ALTER TABLE auth_sessions ADD COLUMN affiliation TEXT;
