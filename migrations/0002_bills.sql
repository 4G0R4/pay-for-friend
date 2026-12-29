-- Bills and their pre-generated bitcoin addresses.
--
-- A *bill* is one recurring obligation: a biller template (route_id, e.g.
-- `sunrun`), the email address the biller sends its receipts to, and the list
-- of addresses the proxy_payer handed over for it.
--
-- Addresses live here rather than in the repo so they are never committed,
-- pushed or shared in a diff. Consequences worth being explicit about:
--
--  * Trust in the destination now rests on this database and on whoever can run
--    `wrangler d1 execute`. The Worker itself still has no write path to these
--    tables — it only ever reads them and marks one row allocated.
--  * Every address is checksum-verified before insertion (scripts/add-bill.mjs)
--    AND again at read time, so a transposed character cannot reach a wallet.
--
-- Addresses are allocated, not derived: each settlement consumes the
-- lowest-numbered unused address, keyed by the receipt's dedupe_key so a
-- re-delivered receipt returns the SAME address instead of burning another.
CREATE TABLE IF NOT EXISTS bills (
  id               TEXT    PRIMARY KEY,        -- 'sunrun-john', stable, appears in logs
  route_id         TEXT    NOT NULL,           -- matches a route id in src/registry/routes.js
  recipient_email  TEXT    NOT NULL,           -- who the biller addresses the receipt to
  proxy_payer      TEXT    NOT NULL,           -- fronts the fiat, receives the bitcoin
  btc_payer        TEXT    NOT NULL,           -- owes the bill, sends the bitcoin
  spread_bps       INTEGER,                    -- NULL = use SPREAD_BPS from env
  spread_favours   TEXT,                       -- NULL = use SPREAD_FAVOURS; else btc_payer|proxy_payer
  active           INTEGER NOT NULL DEFAULT 1,
  note             TEXT,
  created_at       TEXT    NOT NULL
);

-- At most one ACTIVE bill per (template, recipient): two would make it
-- impossible to say which bill a receipt belongs to, and the lookup refuses
-- rather than guessing.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bills_route_recipient_active
  ON bills (route_id, recipient_email) WHERE active = 1;

CREATE TABLE IF NOT EXISTS bill_addresses (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  bill_id       TEXT    NOT NULL REFERENCES bills (id),
  position      INTEGER NOT NULL,              -- 1-based, allocation order
  address       TEXT    NOT NULL,              -- bech32/bech32m only, checksum verified
  dedupe_key    TEXT,                          -- NULL = unused; set when allocated
  allocated_at  TEXT,
  UNIQUE (bill_id, position),
  UNIQUE (address)                             -- reuse links payments on-chain
);

-- One receipt gets one address, for ever. Enforces idempotency at the schema
-- level, so a replayed receipt cannot consume a second address even if two
-- invocations race.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bill_addresses_dedupe
  ON bill_addresses (bill_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bill_addresses_unused
  ON bill_addresses (bill_id, position) WHERE dedupe_key IS NULL;
