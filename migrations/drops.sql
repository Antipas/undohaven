-- Anonymous encrypted drops. Apply by hand at deploy time.
-- AUTO_MIGRATE is off in production. This file does not run by itself.
-- Ciphertext goes in the existing R2 bucket undohaven-chunks, key drops/<id>.
-- The decryption key is not a column. It lives only in the URL fragment.

CREATE TABLE IF NOT EXISTS drops (
  id TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drops_expires ON drops (expires_at);
CREATE INDEX IF NOT EXISTS idx_drops_ip ON drops (ip_hash, expires_at);

CREATE TABLE IF NOT EXISTS drop_rates (
  ip_hash TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hits INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (ip_hash, window_start)
);
