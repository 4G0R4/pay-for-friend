#!/usr/bin/env node
/**
 * Load a bill and its bitcoin addresses into D1 or the Turso database.
 *
 * Shows the exact SQL, asks, then applies it with wrangler (D1) or Turso's HTTP
 * pipeline API. The confirmation is the point, not ceremony: the destination is
 * the one thing in this system that money follows, so a human reads the
 * statements before they run.
 *
 * Writes to the LOCAL D1 database unless --remote is given, matching wrangler's
 * own default — the dangerous one should be the one you have to ask for.
 * `--turso` selects the remote Turso database used by the Vercel deployment. It
 * reads TURSO_DATABASE_URL and TURSO_AUTH_TOKEN from the environment, so the
 * token never appears in the process list or shell history.
 *
 * Every address is checksum-verified here, before it can reach the database. A
 * transposed character is caught now rather than by sending bitcoin to an
 * address nobody holds the key to.
 *
 * Usage
 * -----
 *   # new bill
 *   node scripts/add-bill.mjs \
 *     --id sunrun-john \
 *     --route sunrun \
 *     --recipient john.smith@gmail.com \
 *     --proxy Alice \
 *     --btc-payer John \
 *     --addresses ./addresses.txt > bill.sql
 *
 *   # a Lightning bill — one reusable address, no list
 *   node scripts/add-bill.mjs \\
 *     --id sunrun-paulo --route sunrun --recipient john.smith@gmail.com \\
 *     --proxy Paulo --btc-payer V \\
 *     --ln-address paulo@walletofsatoshi.com > bill.sql
 *
 *   # more addresses for an existing bill
 *   node scripts/add-bill.mjs --id sunrun-john --append --addresses ./more.txt > more.sql
 *
 *   # print the SQL and apply nothing, to pipe or keep
 *   node scripts/add-bill.mjs --sql-only … > bill.sql
 *
 *   # load into the Turso database used by the Vercel deployment
 *   export TURSO_DATABASE_URL='libsql://…' TURSO_AUTH_TOKEN='…'
 *   node scripts/add-bill.mjs --turso \
 *     --id sunrun-john --route sunrun --recipient john.smith@gmail.com \
 *     --proxy Alice --btc-payer John --addresses ./addresses.txt
 *
 * `--addresses` takes a file of one address per line; blank lines and `#`
 * comments are ignored. `-` reads stdin.
 */
import { readFileSync, writeFileSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { tmpdir } from 'node:os';
import { join as joinPath, dirname as dirName } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyAddress } from '../src/settle/address.js';
import { parseLnAddress } from '../src/settle/lnaddress.js';
import { normalizeDbUrl } from '../src/vercel/db.js';

function parseArgs(argv) {
  const out = {
    append: false, allowTestnet: false, remote: false, remoteExplicit: false,
    localExplicit: false, turso: false, sqlOnly: false, yes: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v == null || v.startsWith('--')) die(`${a} needs a value`);
      i += 1;
      return v;
    };
    switch (a) {
      case '--id': out.id = next(); break;
      case '--route': out.route = next(); break;
      case '--recipient': out.recipient = next(); break;
      case '--proxy': out.proxy = next(); break;
      case '--btc-payer': out.btcPayer = next(); break;
      case '--addresses': out.addresses = next(); break;
      case '--ln-address': out.lnAddress = next(); break;
      case '--spread-bps': out.spreadBps = next(); break;
      case '--spread-favours': out.spreadFavours = next(); break;
      case '--note': out.note = next(); break;
      case '--append': out.append = true; break;
      case '--remote': out.remote = true; out.remoteExplicit = true; break;
      case '--local': out.remote = false; out.localExplicit = true; break;
      case '--turso': out.turso = true; break;
      case '--sql-only': out.sqlOnly = true; break;
      case '-y': case '--yes': out.yes = true; break;
      case '--allow-testnet': out.allowTestnet = true; break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: die(`unknown argument: ${a}`);
    }
  }
  if (out.turso && (out.remoteExplicit || out.localExplicit)) {
    die('--turso cannot be combined with --remote or --local: Turso is always remote');
  }
  return out;
}

function usage() {
  process.stdout.write(readFileSync(new URL(import.meta.url)).toString().split('*/')[0].replace(/^#![^\n]*\n/, ''));
}

function die(msg) {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(1);
}

/** SQLite string literal. Single quotes are doubled; nothing else needs escaping. */
function q(value) {
  if (value == null) return 'NULL';
  return `'${String(value).replace(/'/g, "''")}'`;
}

const args = parseArgs(process.argv.slice(2));
if (!args.id) die('--id is required');
if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(args.id)) {
  die('--id must be lowercase letters, digits, hyphen or underscore');
}
// A Lightning bill has no address list: a Lightning Address is one reusable
// identifier, so there is nothing to pre-generate and nothing to exhaust.
if (args.lnAddress) {
  if (args.addresses) die('--ln-address and --addresses are mutually exclusive: a bill settles on one rail');
  if (args.append) die('--append adds on-chain addresses; a Lightning bill has none');
  const parsed = parseLnAddress(args.lnAddress);
  if (!parsed.ok) die(`--ln-address is not a Lightning Address: ${parsed.reason}`);
  args.lnAddress = parsed.address;
} else if (!args.addresses) {
  die('give --addresses (on-chain) or --ln-address (Lightning)');
}

if (!args.append) {
  for (const [flag, value] of [
    ['--route', args.route],
    ['--recipient', args.recipient],
    ['--proxy', args.proxy],
    ['--btc-payer', args.btcPayer],
  ]) {
    if (!value) die(`${flag} is required for a new bill (use --append to add addresses to an existing one)`);
  }
  if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(args.recipient)) die('--recipient is not an email address');
  if (args.spreadFavours && !['btc_payer', 'proxy_payer'].includes(args.spreadFavours)) {
    die('--spread-favours must be btc_payer or proxy_payer');
  }
  if (args.spreadBps != null && !/^\d{1,5}$/.test(args.spreadBps)) die('--spread-bps must be a whole number');
}

const raw = args.lnAddress
  ? ''
  : args.addresses === '-'
    ? readFileSync(0, 'utf8')
    : readFileSync(args.addresses, 'utf8');

const addresses = raw
  .split(/\r?\n/)
  .map((l) => l.replace(/#.*$/, '').trim())
  .filter(Boolean);

if (!args.lnAddress && !addresses.length) die('no addresses found in the input');

// Verify EVERY address before emitting a single statement. A partial load would
// leave the list with a gap that only shows up as a refused settlement months
// later.
const problems = [];
const seen = new Map();
addresses.forEach((address, i) => {
  const line = i + 1;
  const verified = verifyAddress(address);
  if (!verified.ok) {
    problems.push(`line ${line}: ${address} — ${verified.reason}`);
    return;
  }
  if (seen.has(address)) {
    problems.push(`line ${line}: ${address} — duplicate of line ${seen.get(address)}`);
    return;
  }
  seen.set(address, line);
  if (verified.network !== 'mainnet' && !args.allowTestnet) {
    problems.push(`line ${line}: ${address} — ${verified.network} address (pass --allow-testnet if deliberate)`);
  }
});

if (problems.length) {
  process.stderr.write(`refusing to emit SQL, ${problems.length} problem(s):\n`);
  for (const p of problems) process.stderr.write(`  ${p}\n`);
  process.exit(1);
}

const now = new Date().toISOString();
const statements = [];
if (!args.append) {
  statements.push(
    'INSERT INTO bills (id, route_id, recipient_email, proxy_payer, btc_payer, ' +
      'spread_bps, spread_favours, active, note, ln_address, created_at) VALUES (\n' +
      `  ${q(args.id)}, ${q(args.route)}, ${q(args.recipient.toLowerCase())}, ` +
      `${q(args.proxy)}, ${q(args.btcPayer)}, ` +
      `${args.spreadBps != null ? Number(args.spreadBps) : 'NULL'}, ${q(args.spreadFavours ?? null)}, ` +
      `1, ${q(args.note ?? null)}, ${q(args.lnAddress ?? null)}, ${q(now)}\n)`,
  );
}

// One statement per address, each reading the current maximum position, so this
// works identically for a new bill and for an append.
for (const address of addresses) {
  statements.push(
    'INSERT INTO bill_addresses (bill_id, position, address) VALUES (' +
      `${q(args.id)}, ` +
      `(SELECT COALESCE(MAX(position), 0) FROM bill_addresses WHERE bill_id = ${q(args.id)}) + 1, ` +
      `${q(address)})`,
  );
}

const out = [];
out.push(`-- generated by scripts/add-bill.mjs at ${now}`);
out.push(
  args.lnAddress
    ? `-- bill ${args.id}: Lightning, ${args.lnAddress}`
    : `-- bill ${args.id}: ${addresses.length} on-chain address(es)`,
);
out.push('');
for (const statement of statements) {
  out.push(`${statement};`);
  out.push('');
}
const sql = `${out.join('\n')}\n`;

// --sql-only keeps the original behaviour: print and touch nothing, for
// piping into a file or into wrangler by hand.
if (args.sqlOnly) {
  process.stdout.write(sql);
  process.exit(0);
}

/** The database name wrangler.toml declares, so this cannot target the wrong one. */
function databaseName() {
  const root = joinPath(dirName(fileURLToPath(import.meta.url)), '..');
  const toml = readFileSync(joinPath(root, 'wrangler.toml'), 'utf8');
  const m = /^\s*database_name\s*=\s*"([^"]+)"/m.exec(toml);
  if (!m) die('no database_name in wrangler.toml');
  return m[1];
}

let db;
let turso;
let target;
if (args.turso) {
  const rawUrl = String(process.env.TURSO_DATABASE_URL ?? '').trim();
  if (!rawUrl) die('TURSO_DATABASE_URL is required for --turso');
  const baseUrl = normalizeDbUrl(rawUrl);
  if (!baseUrl) die('TURSO_DATABASE_URL is not a libsql:// or https:// URL');
  const token = String(process.env.TURSO_AUTH_TOKEN ?? '').trim();
  if (!token) die('TURSO_AUTH_TOKEN is required for --turso');
  turso = { baseUrl, token };
  db = new URL(baseUrl).host;
  target = `Turso REMOTE (${db})`;
} else {
  db = databaseName();
  target = args.remote ? 'REMOTE (the deployed database)' : 'local (wrangler dev only)';
}

process.stderr.write(`\n${'─'.repeat(72)}\n`);
process.stderr.write(sql);
process.stderr.write(`${'─'.repeat(72)}\n`);
process.stderr.write(
  args.lnAddress
    ? `bill ${args.id}: Lightning, ${args.lnAddress}\n`
    : `bill ${args.id}: ${addresses.length} on-chain address(es), checksums verified\n`,
);
process.stderr.write(`database: ${db}\ntarget:   ${target}\n\n`);

if (!args.yes) {
  if (!process.stdin.isTTY) {
    // Never apply unattended on an assumed yes: a pipeline that meant to review
    // the SQL would otherwise write to production silently.
    die('not a terminal: re-run with --yes to apply, or --sql-only to print the SQL');
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = (await rl.question(`Apply this to ${target}? [y/N] `)).trim().toLowerCase();
  rl.close();
  if (answer !== 'y' && answer !== 'yes') {
    process.stderr.write('aborted, nothing written\n');
    process.exit(1);
  }
}

/** Apply every statement through Turso's HTTP pipeline API. */
async function applyTurso({ baseUrl, token }, list) {
  const body = JSON.stringify({
    requests: [
      ...list.map((statement) => ({ type: 'execute', stmt: { sql: statement } })),
      { type: 'close' },
    ],
  });
  let res;
  try {
    res = await fetch(`${baseUrl}/v2/pipeline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body,
    });
  } catch (err) {
    const detail = err?.cause?.code || err?.message || err;
    process.stderr.write(`error: could not reach Turso: ${String(detail)}\n`);
    return 1;
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    process.stderr.write(`error: Turso returned HTTP ${res.status} with a non-JSON body\n`);
    return 1;
  }
  if (!res.ok || json?.error) {
    process.stderr.write(
      `error: Turso returned HTTP ${res.status}: ${json?.error ?? json?.message ?? 'request failed'}\n`,
    );
    return 1;
  }
  const results = Array.isArray(json?.results) ? json.results : [];
  const failed = results.findIndex((r) => r?.type === 'error');
  if (failed >= 0) {
    const message = results[failed].error?.message || results[failed].error || 'unknown';
    process.stderr.write(`error: statement ${failed + 1} failed: ${message}\n`);
    return 1;
  }
  if (results.filter((r) => r?.type === 'ok').length < list.length) {
    process.stderr.write('error: Turso did not confirm every statement\n');
    return 1;
  }
  return 0;
}

let code = 1;
if (turso) {
  code = await applyTurso(turso, statements);
} else {
  // Via a file rather than --command: the statements are many and contain
  // quotes, and a temp file keeps them off the process list, where a shared
  // machine could read them.
  const dir = mkdtempSync(joinPath(tmpdir(), 'pffa-bill-'));
  const file = joinPath(dir, 'bill.sql');
  try {
    writeFileSync(file, sql, { mode: 0o600 });
    const run = spawnSync(
      'npx',
      ['wrangler', 'd1', 'execute', db, args.remote ? '--remote' : '--local', '--yes', `--file=${file}`],
      { stdio: 'inherit' },
    );
    code = run.status ?? 1;
  } finally {
    // The file holds real destination addresses; it does not outlive the command.
    try {
      unlinkSync(file);
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

if (code !== 0) {
  const check = args.turso
    ? '  read the bills table with your Turso SQL client or the dashboard\n'
    : `  npx wrangler d1 execute ${db} ${args.remote ? '--remote' : '--local'} --command "SELECT id FROM bills"\n`;
  process.stderr.write(
    '\nnothing was applied, or only part of it. If the error mentions UNIQUE, the bill id\n' +
      'or one of the addresses is already in the database — check with:\n' +
      check,
  );
  process.exit(code);
}
process.stderr.write(`\napplied to ${target}.\n`);
