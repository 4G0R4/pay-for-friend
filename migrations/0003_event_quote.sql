-- The payment request each receipt produced, recorded alongside the decision.
--
-- Without these the audit log says a notification was sent but not what it
-- asked for, which is the one thing you would want to reconstruct later: which
-- address, how many sats, at what rate, and from which source.
--
-- `quote_status` is `ok` only when a `bitcoin:` URI was actually presented;
-- every other value is a stated refusal (see QUOTE_STATUS in src/settle/quote.js).
ALTER TABLE ingest_events ADD COLUMN quote_status TEXT;
ALTER TABLE ingest_events ADD COLUMN bill_id TEXT;
ALTER TABLE ingest_events ADD COLUMN sats INTEGER;
ALTER TABLE ingest_events ADD COLUMN rate_usd REAL;
ALTER TABLE ingest_events ADD COLUMN rate_source TEXT;
ALTER TABLE ingest_events ADD COLUMN btc_address TEXT;
ALTER TABLE ingest_events ADD COLUMN address_position INTEGER;
ALTER TABLE ingest_events ADD COLUMN addresses_remaining INTEGER;
