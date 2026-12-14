-- First observation of each completed session is immutable through the app.
CREATE TABLE IF NOT EXISTS research_observations (
  model_version TEXT NOT NULL,
  signal_date TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (model_version, signal_date)
);
