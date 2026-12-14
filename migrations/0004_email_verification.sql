CREATE TABLE IF NOT EXISTS email_verifications (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('bind', 'unbind')),
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  request_ip TEXT NOT NULL DEFAULT '',
  consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_email_verifications_lookup
ON email_verifications(email, purpose, created_at);

CREATE INDEX IF NOT EXISTS idx_email_verifications_ip
ON email_verifications(request_ip, created_at);
