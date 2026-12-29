#!/usr/bin/env node
/**
 * Replay a saved biller email through the whole pipeline, locally.
 *
 * This is the answer to "I want to re-send that email to see what happens".
 * Forwarding it by hand does not work — the Forward button rewrites `From` and
 * breaks the biller's DKIM signature, so the message can never match or
 * authenticate (see docs/deployment.md, step 5). Replaying the
 * saved bytes has neither problem: they are the original message, byte for
 * byte, headers and signature intact.
 *
 * DRY RUN BY DEFAULT. Nothing is published and no real database is touched: the
 * bills and addresses live in an in-memory SQLite built from the real migration
 * files. Pass --notify to actually publish to ntfy.
 *
 * Get the .eml: Gmail -> open the message -> ⋮ -> Show original -> Download.
 *
 * Usage
 * -----
 *   # what would happen, nothing sent
 *   node scripts/replay.mjs ./sunrun-notice.eml
 *
 *   # with a bill configured, to see the payment request
 *   node scripts/replay.mjs ./scmu-receipt.eml \
 *     --bill scmu:john.smith@gmail.com:bc1q...,bc1q...
 *
 *   # an advance notice, then fast-forward the cron to the day after
 *   node scripts/replay.mjs ./sunrun-notice.eml \
 *     --bill sunrun:john.smith@gmail.com:bc1q... --cron-on 2026-12-02
 *
 *   # actually push it to your phone
 *   node scripts/replay.mjs ./sunrun-notice.eml --notify
 *
 * Flags
 * -----
 *   --bill <route>:<recipient>:<addr>[,<addr>…]   seed one bill, in memory only
 *   --cron-on <YYYY-MM-DD>   also run the deferred-settlement cron as if it
 *                            were this date
 *   --authserv <id>          override TRUSTED_AUTHSERV_IDS (see the note the
 *                            script prints if DKIM does not verify)
 *   --envelope-from <addr>   override the SMTP sender (default: Return-Path)
 *   --envelope-to <addr>     override the routed address (default: To)
 *   --rate <usd>             fixed BTC/USD rate instead of a live fetch
 *   --notify                 really publish to ntfy
 */
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleIncomingEmail } from '../src/ingest/handler.js';
import { buildNotification, buildDueCheckNotification } from '../src/notify/ntfy.js';
import { runDueChecks } from '../src/settle/due.js';
import { listChecks } from '../src/store/checks.js';
import { routeById, routesFor } from '../src/registry/routes.js';
import { parseEml } from '../src/parse/mime.js';
import { addressOf } from '../src/parse/fields.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function die(msg) {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { notify: false };
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v == null || v.startsWith('--')) die(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === '--notify') out.notify = true;
    else if (a === '--bill') out.bill = next();
    else if (a === '--cron-on') out.cronOn = next();
    else if (a === '--authserv') out.authserv = next();
    else if (a === '--envelope-from') out.envelopeFrom = next();
    else if (a === '--envelope-to') out.envelopeTo = next();
    else if (a === '--rate') out.rate = Number(next());
    else if (a === '-h' || a === '--help') {
      process.stdout.write(readFileSync(new URL(import.meta.url)).toString().split('*/')[0]);
      process.exit(0);
    } else if (a.startsWith('--')) die(`unknown argument: ${a}`);
    else files.push(a);
  }
  if (files.length !== 1) die('give exactly one .eml file');
  out.file = files[0];
  return out;
}

/**
 * Read the `[vars]` block out of wrangler.toml, so a replay sees the same
 * configuration production does. Deliberately minimal: a full TOML parser is
 * not worth a dependency for one flat table of strings.
 */
function wranglerVars() {
  let toml;
  try {
    toml = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
  } catch {
    return {};
  }
  const start = toml.indexOf('\n[vars]');
  if (start === -1) return {};
  const rest = toml.slice(start + 7);
  const end = rest.search(/\n\[[^\]]+\]/);
  const block = end === -1 ? rest : rest.slice(0, end);
  const vars = {};
  for (const line of block.split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"(.*)"\s*$/.exec(line);
    if (m) vars[m[1]] = m[2];
  }
  return vars;
}

const require = createRequire(import.meta.url);
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  die('node:sqlite is unavailable; this script needs Node 22.5 or newer');
}

/** In-memory D1 stand-in, built from the real migration files. */
function memoryDb() {
  const sqlite = new DatabaseSync(':memory:');
  const dir = join(ROOT, 'migrations');
  for (const file of readdirSync(dir).sort()) {
    if (file.endsWith('.sql')) sqlite.exec(readFileSync(join(dir, file), 'utf8'));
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

function seedBill(db, spec) {
  const [route, recipient, addresses] = spec.split(':');
  if (!route || !recipient || !addresses) {
    die('--bill must be <route>:<recipient>:<addr>[,<addr>…]');
  }
  if (!routeById(route, routesFor({ ENABLE_TEST_ROUTE: '1' }))) die(`unknown route: ${route}`);
  const list = addresses.split(',').map((a) => a.trim()).filter(Boolean);
  db.sqlite
    .prepare(
      `INSERT INTO bills (id, route_id, recipient_email, proxy_payer, btc_payer,
                          spread_bps, spread_favours, active, note, created_at)
       VALUES ('replay', ?, ?, 'ReplayProxy', 'ReplayPayer', NULL, NULL, 1, 'replay', ?)`,
    )
    .run(route, recipient.toLowerCase(), new Date().toISOString());
  list.forEach((address, i) => {
    db.sqlite
      .prepare('INSERT INTO bill_addresses (bill_id, position, address) VALUES (?, ?, ?)')
      .run('replay', i + 1, address);
  });
  return { route, recipient, count: list.length };
}

function show(label, note) {
  const bar = '─'.repeat(72);
  console.log(`\n${bar}\n${label}\n${bar}`);
  if (!note) {
    console.log('(no notification — NTFY_URL is empty, or this outcome is silent by design)');
    return;
  }
  console.log(`TITLE    ${note.title}`);
  console.log(`PRIORITY ${note.priority}   TAGS ${note.tags}`);
  console.log(`CLICK    ${note.click ?? '(none)'}`);
  console.log(`\n${note.body}`);
}

// ─── main ────────────────────────────────────────────────────────────────────

const args = parseArgs(process.argv.slice(2));
const raw = new Uint8Array(readFileSync(args.file));

// Recover the envelope from the saved headers. Return-Path is what the sending
// MTA used, which is the closest thing a saved copy has to the real envelope.
let headers;
try {
  ({ headers } = parseEml(raw));
} catch (err) {
  die(`cannot parse ${args.file}: ${err.message}`);
}
const envelopeFrom =
  args.envelopeFrom || addressOf(headers.get('return-path')) || addressOf(headers.get('from'));
const envelopeTo =
  args.envelopeTo || addressOf(headers.get('delivered-to')) || addressOf(headers.get('to'));

const vars = wranglerVars();
const env = {
  ...vars,
  // Never re-forward a replay to a human inbox: it would look like a second
  // real receipt arriving.
  ARCHIVE_TO: '',
  TRUSTED_AUTHSERV_IDS: args.authserv ?? vars.TRUSTED_AUTHSERV_IDS ?? '',
  NTFY_URL: args.notify ? vars.NTFY_URL ?? '' : vars.NTFY_URL ?? '',
};

const db = memoryDb();
const seeded = args.bill ? seedBill(db, args.bill) : null;

console.log(`replaying ${args.file}`);
console.log(`  from      ${envelopeFrom ?? '(unknown)'}`);
console.log(`  to        ${envelopeTo ?? '(unknown)'}`);
console.log(`  authserv  ${env.TRUSTED_AUTHSERV_IDS || '(none — every receipt will be held)'}`);
console.log(`  bill      ${seeded ? `${seeded.route} → ${seeded.recipient}, ${seeded.count} address(es)` : '(none)'}`);
console.log(`  mode      ${args.notify ? 'LIVE — will publish to ntfy' : 'dry run — nothing sent'}`);

const published = [];
const fetchImpl = async (url, init) => {
  if (env.NTFY_URL && url.startsWith(env.NTFY_URL)) {
    published.push(url);
    if (!args.notify) return { ok: true, status: 200 }; // swallowed
    return globalThis.fetch(url, init);
  }
  return globalThis.fetch(url, init);
};

const rate = Number.isFinite(args.rate)
  ? { ok: true, usdPerBtc: args.rate, source: 'replay-flag', asOf: new Date().toISOString() }
  : undefined;

const result = await handleIncomingEmail(
  { from: envelopeFrom, to: envelopeTo, raw, rawSize: raw.length, forward: async () => {} },
  env,
  { db, fetchImpl, ...(rate ? { rate } : {}) },
);

console.log(`\noutcome   ${result.outcome}`);
console.log(`reason    ${result.reason ?? '(none)'}`);
console.log(`route     ${result.routeId ?? '(none)'}`);
if (result.facts) console.log(`facts     ${JSON.stringify(result.facts)}`);
console.log(`quote     ${result.quote?.status ?? '(none)'}`);
if (result.scheduledCheck) console.log(`check     ${JSON.stringify(result.scheduledCheck)}`);

// The single most common replay surprise, so name it rather than leaving the
// operator to work it out.
if (!result.dkim?.verified && result.dkim?.reason === 'untrusted_authserv_id') {
  console.log(
    `\nNOTE  DKIM did not verify: this copy's topmost Authentication-Results was stamped by` +
      `\n      "${result.dkim.authservId}", but TRUSTED_AUTHSERV_IDS is "${env.TRUSTED_AUTHSERV_IDS}".` +
      `\n      A message saved out of Gmail was received by Gmail, so it carries Gmail's header on` +
      `\n      top. To replay it as though it arrived directly, pass:` +
      `\n          --authserv ${result.dkim.authservId}`,
  );
}

show('NOTIFICATION ON ARRIVAL', buildNotification(result, env, {
  quote: result.quote,
  scheduledCheck: result.scheduledCheck,
}));

if (args.cronOn) {
  const checks = (await listChecks(db)).rows;
  if (!checks.length) {
    console.log('\n(--cron-on given, but this message booked no deferred check)');
  } else {
    const summary = await runDueChecks(env, {
      db,
      fetchImpl,
      now: () => new Date(`${args.cronOn}T15:00:00Z`),
      ...(rate ? { rate } : {}),
    });
    console.log(`\ncron on ${args.cronOn}: fired ${summary.fired}, failed ${summary.failed}`);
    for (const r of summary.results) {
      // Re-render exactly what the cron published, from the quote it used.
      show(
        `DEFERRED NOTIFICATION (cron, ${args.cronOn})`,
        // The settlement matters: it carries the token for the mark-paid link,
        // so leaving it out silently drops that line from the replay.
        buildDueCheckNotification({
          check: r.check,
          quote: r.quote,
          route: r.route,
          settlement: r.settlement,
          env,
        }),
      );
    }
  }
}

console.log(
  args.notify
    ? `\npublished ${published.length} notification(s) to ${env.NTFY_URL}`
    : `\ndry run: ${published.length} notification(s) suppressed. Re-run with --notify to send.`,
);
