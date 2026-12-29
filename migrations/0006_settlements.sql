-- Payment requests and whether the btc_payer has paid them.
--
-- One row per request actually presented, from either source:
--   'receipt'         a confirmation receipt that settled on arrival
--   'scheduled_check' an advance-notice charge, fired by the cron
--
-- Until now the system could ask for money but never knew whether it arrived.
-- This is the smallest thing that closes that loop without watching the
-- blockchain: the btc_payer says so, by opening a link.
--
-- `token` is a capability. Whoever holds it can mark the settlement paid, with
-- no other authentication — that is what makes the link one tap from a phone.
-- It can only ever change this row's paid state; it cannot move money, read
-- another settlement, or reach the dashboard.
--
-- `sats`, `address` and `uri` are frozen at the moment of the request and
-- re-sent verbatim in every reminder. A reminder is a reminder of an existing
-- request, not a new quote at today's price.
CREATE TABLE IF NOT EXISTS settlements (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Idempotency. A receipt's dedupe key, or `check:<id>` for a scheduled one.
  -- A re-delivered receipt must reuse its settlement, not open a second one.
  settle_key        TEXT    NOT NULL UNIQUE,
  token             TEXT    NOT NULL UNIQUE,
  source            TEXT    NOT NULL,            -- receipt | scheduled_check
  route_id          TEXT    NOT NULL,
  bill_id           TEXT,
  cents             INTEGER NOT NULL,
  sats              INTEGER NOT NULL,
  rate_usd          REAL,
  rate_source       TEXT,
  address           TEXT    NOT NULL,
  address_position  INTEGER,
  uri               TEXT    NOT NULL,
  confirmation_id   TEXT,
  charged_on        TEXT,                        -- the biller's own date
  status            TEXT    NOT NULL DEFAULT 'unpaid',  -- unpaid | paid | cancelled | expired
  txid              TEXT,
  paid_at           TEXT,
  -- Reminder bookkeeping. `last_notified_on` is a DATE so "already asked today"
  -- is a string comparison, which keeps the cron query trivial.
  reminders         INTEGER NOT NULL DEFAULT 0,
  last_notified_on  TEXT,
  created_at        TEXT    NOT NULL
);

-- The cron's only query: what is still unpaid and not yet asked about today.
CREATE INDEX IF NOT EXISTS idx_settlements_unpaid
  ON settlements (last_notified_on) WHERE status = 'unpaid';

CREATE INDEX IF NOT EXISTS idx_settlements_created
  ON settlements (created_at DESC);
