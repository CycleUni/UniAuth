-- Performance indexes for staff lookups, sanctions history, verification feeds and student-ID moderation queues.

CREATE INDEX IF NOT EXISTS ix_users_platform_admin ON users (id) WHERE is_platform_admin = 1;
CREATE INDEX IF NOT EXISTS ix_sanctions_user ON account_sanctions (user_id);
CREATE INDEX IF NOT EXISTS ix_sv_created ON school_verifications (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_sir_school_student_no ON student_id_requests (school_id, student_number);
CREATE INDEX IF NOT EXISTS ix_sir_image ON student_id_requests (id) WHERE image_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_sir_reviewed_by ON student_id_requests (reviewed_by) WHERE reviewed_by IS NOT NULL;
