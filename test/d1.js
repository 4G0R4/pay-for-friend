import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/**
 * `node:sqlite` arrived in Node 22.5 and the project supports Node 18+, so it
 * is loaded at runtime rather than imported. A require, not an import, also
 * keeps vite's resolver out of it — it does not know the specifier.
 *
 * Suites that need real SQL check `SQLITE_AVAILABLE` and skip rather than fail
 * on an older runtime. Everything else in the suite is pure and runs anywhere.
 */
const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}
export const SQLITE_AVAILABLE = DatabaseSync !== null;

/**
 * An in-memory stand-in for a D1Database, backed by real SQLite and the real
 * migration files.
 *
 * Real SQL matters here: the schema carries the constraints the design relies
 * on — one active bill per (route, recipient), one address per receipt, no
 * address twice — and a hand-written fake would assert those were enforced
 * without ever enforcing them.
 */
export function memoryD1() {
  const sqlite = new DatabaseSync(':memory:');
  // exec() runs a whole script, so the migration files are applied verbatim —
  // comments, semicolons and all. Splitting them by hand here would be a second
  // SQL parser to get wrong.
  for (const file of readdirSync(MIGRATIONS).sort()) {
    if (!file.endsWith('.sql')) continue;
    sqlite.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return {
    sqlite,
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      let bound = [];
      const api = {
        bind(...args) {
          bound = args;
          return api;
        },
        async first() {
          return stmt.get(...bound) ?? null;
        },
        async all() {
          return { results: stmt.all(...bound) };
        },
        async run() {
          return stmt.run(...bound);
        },
      };
      return api;
    },
  };
}

/** Insert a bill plus its address list, as scripts/add-bill.mjs would. */
export function seedBill(db, { id, routeId, recipient, addresses, ...rest }) {
  db.sqlite
    .prepare(
      `INSERT INTO bills (id, route_id, recipient_email, proxy_payer, btc_payer,
                          spread_bps, spread_favours, active, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      id,
      routeId,
      recipient.toLowerCase(),
      rest.proxyPayer ?? 'Alice',
      rest.btcPayer ?? 'John',
      rest.spreadBps ?? null,
      rest.spreadFavours ?? null,
      rest.active ?? 1,
      '2026-11-29T00:00:00.000Z',
    );
  addresses.forEach((address, i) => {
    db.sqlite
      .prepare('INSERT INTO bill_addresses (bill_id, position, address) VALUES (?, ?, ?)')
      .run(id, i + 1, address);
  });
}

/** Three valid mainnet addresses, from the BIP-173/350 test vectors. */
export const ADDRESSES = [
  'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
  'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3',
  'bc1pmfr3p9j00pfxjh0zmgp99y8zftmd3s5pmedqhyptwy6lm87hf5sspknck9',
];
