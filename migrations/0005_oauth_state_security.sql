-- 0005_oauth_state_security.sql — Phase 6.0 OAuth hardening (B1 fix).
-- Additive only. No existing table is touched; the stored Google refresh
-- token (settings.google_refresh_token) is never modified by this migration.
--
-- Design decisions (see docs/OAUTH-HARDENING-BLUEPRINT-6.0-REVIEW.md):
--   * One secret per flow: the cookie holds the raw state; D1 stores only
--     its SHA-256 hash. No separate browser-binding hash column — the
--     cookie IS the binding (callback must present the same state in the
--     URL param AND the cookie, and its hash must match this row).
--   * Timestamps are INTEGER unix seconds (blueprint choice).
--   * Purpose is pinned to 'google_connect' by CHECK.
--   * PKCE verifier is NOT stored here: it travels in its own HttpOnly
--     cookie (__Host-ip_oauth_verifier) and is never persisted.
--   * No automatic deletion: expired rows are removed by a bounded
--     cleanup during OAuth start (max 50 rows), never by a scheduled job.
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose = 'google_connect'),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires_at
  ON oauth_states(expires_at);
