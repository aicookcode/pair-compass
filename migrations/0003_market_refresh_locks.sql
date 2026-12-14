CREATE TABLE IF NOT EXISTS market_refresh_locks (
  cache_key TEXT PRIMARY KEY,
  session_day TEXT NOT NULL,
  claimed_at TEXT NOT NULL
);
