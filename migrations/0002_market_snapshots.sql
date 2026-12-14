CREATE TABLE IF NOT EXISTS market_snapshots (
  cache_key TEXT PRIMARY KEY,
  session_day TEXT,
  fetched_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
