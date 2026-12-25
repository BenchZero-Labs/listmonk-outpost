-- Signups waiting for confirmation, or confirmed and waiting for the home sync to collect them.
-- Rows are deleted once the sync job acknowledges them, so the cloud copy is short-lived.
CREATE TABLE IF NOT EXISTS signups (
  id            TEXT PRIMARY KEY,
  list_key      TEXT NOT NULL,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL DEFAULT '',
  token_hash    TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL CHECK (status IN ('pending', 'confirmed')),
  created_at    INTEGER NOT NULL,
  confirmed_at  INTEGER,
  last_sent_at  INTEGER NOT NULL,              -- last confirmation email delivered (0 = none yet)
  send_count    INTEGER NOT NULL DEFAULT 1,     -- confirmation emails delivered
  -- Previous link, still accepted: a resend or retry makes a new token, and the earlier email may have arrived after all.
  prev_token_hash TEXT,
  prev_token_expires INTEGER,                   -- the previous link's own expiry (its email's created_at + 7 days)
  -- sending (a round is under way) | sent | retry (the cron tries again at next_send_at) | failed (given up; reported to the sync job)
  send_status   TEXT NOT NULL DEFAULT 'sent',
  send_attempts INTEGER NOT NULL DEFAULT 0,     -- send rounds, delivered or not
  send_fails    INTEGER NOT NULL DEFAULT 0,     -- rounds that failed since the last delivery or signup: the place in the retry schedule
  send_error    TEXT,
  next_send_at  INTEGER,
  send_started_at INTEGER,
  UNIQUE (list_key, email)
);
CREATE INDEX IF NOT EXISTS signups_status ON signups (status, created_at);
CREATE INDEX IF NOT EXISTS signups_send ON signups (send_status, next_send_at);
CREATE INDEX IF NOT EXISTS signups_prev_token ON signups (prev_token_hash);

-- Unsubscribe requests, identified only by Listmonk's subscriber ID + UUID (no email stored).
-- The UUID is part of the key, so a forged request for an id can't block the real one.
-- Kept until the sync job acknowledges them: never deleted by age.
CREATE TABLE IF NOT EXISTS unsubs (
  id          TEXT PRIMARY KEY,
  list_key    TEXT NOT NULL,
  lm_id       INTEGER NOT NULL,
  lm_uuid     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (list_key, lm_id, lm_uuid)
);

-- Per-IP signup throttle. Stores a salted hash of the IP, never the IP itself.
CREATE TABLE IF NOT EXISTS rate (
  key         TEXT PRIMARY KEY,
  window      INTEGER NOT NULL,
  count       INTEGER NOT NULL
);

-- Bounces and spam complaints from the mail provider's webhook, waiting for the home sync to record them in Listmonk.
-- source is the provider's name, and event_id its own event id, so a retried delivery is stored once.
CREATE TABLE IF NOT EXISTS bounces (
  id            TEXT PRIMARY KEY,
  source        TEXT NOT NULL,
  event_id      TEXT NOT NULL UNIQUE,
  email         TEXT NOT NULL,
  type          TEXT NOT NULL CHECK (type IN ('hard', 'soft', 'complaint')),
  campaign_uuid TEXT,
  event         TEXT NOT NULL,
  message_id    TEXT,
  occurred_at   INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bounces_occurred ON bounces (occurred_at);

-- Unsubscribes made through the mail provider's own link or List-Unsubscribe header, from its webhook (Lettermint
-- adds them to broadcast email).
-- Only the address is known, so the sync job looks the subscriber up in Listmonk by email.
-- Kept until the sync job acknowledges them: never deleted by age.
CREATE TABLE IF NOT EXISTS relay_unsubs (
  id          TEXT PRIMARY KEY,
  event_id    TEXT NOT NULL UNIQUE,
  email       TEXT NOT NULL,
  message_id  TEXT,
  occurred_at INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
