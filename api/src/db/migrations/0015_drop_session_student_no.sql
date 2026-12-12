-- UniAuth migration 0015 — stop keeping the SSO student number in auth_sessions (privacy: docs/14 finding 3).
-- The column existed only so the authorization code could hand it to a product, and neither product reads it. The code no longer
-- reads or writes it, so the values already stored are erased here. The column itself stays (always NULL from now on): a rebuild of
-- auth_sessions is not worth the risk, and a code version still running during the deploy can still INSERT NULL into it.
-- Apply AFTER the new code is live (or run it again): the old code writes the number on every school SSO sign-in.
UPDATE auth_sessions SET student_no = NULL WHERE student_no IS NOT NULL;
