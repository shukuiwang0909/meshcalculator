-- Site measurement: one row per event reported by POST /api/_site/events
-- (worker/go-redirect.js). Additive and safe to re-run: CREATE ... IF NOT EXISTS
-- only, so applying it to preview and production never touches older migrations.

CREATE TABLE IF NOT EXISTS shipsite_events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  props TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  sid TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_shipsite_events_occurred_at
  ON shipsite_events (occurred_at);

CREATE INDEX IF NOT EXISTS idx_shipsite_events_name_occurred_at
  ON shipsite_events (name, occurred_at);
