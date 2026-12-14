CREATE TABLE IF NOT EXISTS notification_capacity_alerts (
  alert_key TEXT PRIMARY KEY,
  limit_value INTEGER NOT NULL,
  claimed_at TEXT NOT NULL
);
