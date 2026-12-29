-- Who a message was delivered to, and how to find it again.
--
-- Every message the Worker is handed gets a row, including mail that matches no
-- biller. Those rows were the least useful ones in the table: an `ignored` event
-- recorded the From header and nothing else, which is indistinguishable from
-- mail that never arrived once you are trying to work out why a bill did not
-- settle.
--
-- `envelope_to` and `recipients` matter especially now that bills are keyed on
-- (route, recipient_email): "no bill matched" is unanswerable without knowing
-- which address the biller actually wrote to.
--
-- `message_id` is the handle for finding the same message in the ARCHIVE_TO
-- inbox, where the full body lives. Nothing here stores a body.
ALTER TABLE ingest_events ADD COLUMN envelope_to TEXT;
ALTER TABLE ingest_events ADD COLUMN recipients TEXT;   -- JSON array of addresses
ALTER TABLE ingest_events ADD COLUMN message_id TEXT;
ALTER TABLE ingest_events ADD COLUMN size_bytes INTEGER;

CREATE INDEX IF NOT EXISTS idx_ingest_events_outcome
  ON ingest_events (outcome, received_at DESC);
