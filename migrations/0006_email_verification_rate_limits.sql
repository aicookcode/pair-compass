CREATE INDEX IF NOT EXISTS idx_email_verifications_created_purpose
ON email_verifications(created_at, purpose);
