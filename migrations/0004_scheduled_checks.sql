-- Deferred settlement for advance-notice billers.
--
-- Some billers (Sunrun) mail only "we will withdraw $X on 12/1" and send
-- nothing when the ACH actually lands. Paying on the notice would send bitcoin
-- before the charge clears, and ACH can still fail or be reversed.
--
-- So the notice records a row here, and a daily cron presents the payment
-- request on the day AFTER the stated date, with an instruction to confirm in
-- the biller's own portal first. The human remains the gate: nothing moves
-- until they look, then approve in their own wallet.
--
-- This is NOT settling on silence. The system never concludes the charge
-- happened; it only asks at the right moment.
CREATE TABLE IF NOT EXISTS scheduled_checks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Idempotency for the NOTICE: a re-delivered advance notice must not create
  -- a second check and so a second payment request for one charge.
  notice_key       TEXT    NOT NULL UNIQUE,
  route_id         TEXT    NOT NULL,
  recipient_email  TEXT,                       -- which bill this belongs to
  bill_id          TEXT,                       -- resolved at notice time if possible
  cents            INTEGER NOT NULL,           -- the amount the notice stated
  scheduled_date   TEXT    NOT NULL,           -- YYYY-MM-DD, what the biller said
  due_on           TEXT    NOT NULL,           -- scheduled_date + 1 day; when to ask
  status           TEXT    NOT NULL DEFAULT 'pending',  -- pending | fired | abandoned
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  fired_at         TEXT,
  created_at       TEXT    NOT NULL
);

-- The cron's only query: what is due and still pending.
CREATE INDEX IF NOT EXISTS idx_scheduled_checks_due
  ON scheduled_checks (due_on) WHERE status = 'pending';
