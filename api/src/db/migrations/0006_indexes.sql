-- The audit trail is read by target and by time (admin user detail, default listing); consents are counted by version.
CREATE INDEX IF NOT EXISTS ix_audit_target ON audit_events (target_id, at);
CREATE INDEX IF NOT EXISTS ix_audit_at ON audit_events (at);
CREATE INDEX IF NOT EXISTS ix_consents_version ON user_consents (document, version);
