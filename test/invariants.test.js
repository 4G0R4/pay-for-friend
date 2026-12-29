import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTES } from '../src/registry/routes.js';
import { PARSERS } from '../src/parse/billers/index.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

function walk(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, acc);
    else if (full.endsWith('.js')) acc.push(full);
  }
  return acc;
}

/**
 * The non-custodial property, enforced mechanically rather than left as an
 * intention that erodes. This tool may REQUEST a payment; it must never be able
 * to make one.
 */
describe('structural invariant: no key material, no signing', () => {
  const files = walk(SRC);

  it('imports no bitcoin signing or key-handling library', () => {
    const forbidden = [
      'bitcoinjs-lib', 'tiny-secp256k1', 'noble/secp256k1', 'bip32', 'bip39',
      'ecpair', 'ledger', 'lnd', 'grpc', 'nostr-tools',
    ];
    const offenders = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const mod of forbidden) {
        if (new RegExp(`from\\s+['"][^'"]*${mod.replace('/', '\\/')}`).test(src)) {
          offenders.push(`${f}: ${mod}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('contains no private-key, seed or signing vocabulary', () => {
    const banned = /\b(privateKey|privkey|mnemonic|seedPhrase|signTransaction|signPsbt|wif)\b/;
    const offenders = files.filter((f) => banned.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  /**
   * The Worker reads destination addresses; it must never be able to create or
   * change one. The only column it may write in those tables is `dedupe_key`
   * (plus its timestamp), which marks an address spent.
   *
   * Addresses get in through scripts/add-bill.mjs, which a human runs and whose
   * SQL a human reads. If that ever stops being true, this test fails.
   */
  it('cannot insert, delete or rewrite a destination address', () => {
    const offenders = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      // Comments discuss these tables freely; only SQL matters, so look for the
      // statement shapes rather than the table names alone.
      if (/INSERT\s+INTO\s+(bills|bill_addresses)\b/i.test(src)) offenders.push(`${f}: INSERT`);
      if (/DELETE\s+FROM\s+(bills|bill_addresses)\b/i.test(src)) offenders.push(`${f}: DELETE`);
      if (/DROP\s+TABLE/i.test(src)) offenders.push(`${f}: DROP`);
      // An UPDATE is permitted, but only to set dedupe_key/allocated_at.
      for (const m of src.matchAll(/UPDATE\s+bill_addresses([\s\S]*?)WHERE/gi)) {
        const assigned = [...m[1].matchAll(/(\w+)\s*=/g)].map((a) => a[1]);
        const illegal = assigned.filter((c) => !['dedupe_key', 'allocated_at'].includes(c));
        if (illegal.length) offenders.push(`${f}: UPDATE sets ${illegal.join(', ')}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('has no runtime dependencies at all', () => {
    const pkg = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8'));
    expect(pkg.dependencies ?? {}).toEqual({});
  });
});

/**
 * Local testing must not be able to reach the operator's real phone.
 *
 * `wrangler dev` inherits [vars] from wrangler.toml, so without this override a
 * local cron test publishes a genuine notification carrying addresses from the
 * LOCAL database — indistinguishable from a real payment request on a lock
 * screen. That happened twice before this guard existed.
 */
describe('local dev cannot publish real notifications', () => {
  const devVars = join(SRC, '..', '.dev.vars');

  it('.dev.vars exists and blanks NTFY_URL', () => {
    const text = readFileSync(devVars, 'utf8');
    expect(text).toMatch(/^\s*NTFY_URL\s*=\s*""\s*$/m);
  });

  it('.dev.vars holds no secrets, because it is tracked in git', () => {
    const text = readFileSync(devVars, 'utf8');
    const lines = text
      .split('\n')
      .filter((l) => l.trim() && !l.trim().startsWith('#'));
    // Only ever assignments to the empty string. Anything with a value in a
    // tracked file is a secret waiting to be committed.
    for (const line of lines) {
      expect(line.trim(), line).toMatch(/^[A-Z0-9_]+\s*=\s*""$/);
    }
  });
});

describe('registry integrity', () => {
  it('every route has a parser and unique id', () => {
    const ids = ROUTES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of ROUTES) {
      expect(PARSERS[r.parser_id], `missing parser for ${r.id}`).toBeTruthy();
    }
  });

  it('every route declares which shape of mail it receives', () => {
    // email_kind decides whether a receipt settles on arrival or defers to the
    // cron. A route missing it would silently settle an advance notice on
    // arrival, which is the exact mistake the field exists to prevent.
    for (const r of ROUTES) {
      expect(['confirmation', 'advance_notice', 'verification'], r.id).toContain(r.email_kind);
    }
  });

  it('an advance-notice route says where to confirm the charge', () => {
    // The notification quotes this verbatim, telling the btc_payer where to
    // look before paying. Without it the instruction is useless.
    for (const r of ROUTES.filter((x) => x.email_kind === 'advance_notice')) {
      expect(typeof r.verify_at, r.id).toBe('string');
      expect(r.verify_at.length, r.id).toBeGreaterThan(0);
    }
  });

  it('a verification route pins the hosts its link may point at', () => {
    // This URL comes out of an email body and becomes a tappable link in a
    // notification. Without a host allowlist, a template change — or a sender
    // that slips past pinning — turns the notification into a phishing vector.
    for (const r of ROUTES.filter((x) => x.email_kind === 'verification')) {
      expect(Array.isArray(r.confirm_url_hosts), r.id).toBe(true);
      expect(r.confirm_url_hosts.length, r.id).toBeGreaterThan(0);
      for (const host of r.confirm_url_hosts) {
        expect(host, r.id).toMatch(/^[a-z0-9.-]+$/);
      }
    }
  });

  it('every route pins a sender identity and DKIM domains', () => {
    for (const r of ROUTES) {
      expect(r.from_addresses?.length || r.from_domains?.length, r.id).toBeTruthy();
      expect(r.dkim_domains?.length, r.id).toBeTruthy();
      expect(r.verified, r.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('flags routes whose verification has gone stale', () => {
    // Templates rot when billers redesign. Surfaced as a warning, not a failure,
    // so CI stays green but the staleness is visible.
    const STALE_DAYS = 365;
    const now = Date.now();
    const stale = ROUTES.filter(
      (r) => (now - Date.parse(r.verified)) / 86400000 > STALE_DAYS,
    ).map((r) => `${r.id} (${r.verified})`);
    if (stale.length) console.warn('STALE ROUTES, re-verify:', stale.join(', '));
    expect(Array.isArray(stale)).toBe(true);
  });
});
