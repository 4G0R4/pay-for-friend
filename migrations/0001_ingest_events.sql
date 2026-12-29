-- Append-only audit log of every inbound message and the decision made about it.
--
-- Deliberately stores NO raw message: biller receipts carry full name, phone,
-- masked bank account and routing numbers. Only the extracted facts land here.
--
-- This is the `audit` log, NOT the settlement store. It provides no dedupe and
-- no exactly-once guarantee; `dedupe_key` is recorded for display only.
CREATE TABLE IF NOT EXISTS ingest_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at     TEXT    NOT NULL,
  outcome         TEXT    NOT NULL,
  reason          TEXT,
  route_id        TEXT,
  parser_id       TEXT,
  provider        TEXT,
  envelope_from   TEXT,
  header_from     TEXT,
  subject         TEXT,
  total_cents     INTEGER,
  fee_cents       INTEGER,
  confirmation_id TEXT,
  payment_date    TEXT,
  scheduled_date  TEXT,
  dedupe_key      TEXT,
  dkim_authserv   TEXT,
  dkim_domains    TEXT,
  dkim_verified   INTEGER,
  notified        INTEGER,
  notify_error    TEXT,
  archived        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ingest_events_received_at
  ON ingest_events (received_at DESC);
