CREATE TABLE IF NOT EXISTS subscribers (
  email TEXT PRIMARY KEY,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_sent_at TEXT
);

CREATE TABLE IF NOT EXISTS model_state (
  model_key TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  as_of TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
