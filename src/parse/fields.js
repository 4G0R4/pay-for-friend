/**
 * Field extraction primitives. Every one of these returns null rather than a
 * guess: the parse layer must fail closed, because a wrong number here is a
 * wrong amount of bitcoin.
 */

import { normalizeSpace } from './html.js';

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * Strict money -> integer cents. Deliberately rejects anything with trailing
 * prose so callers must pass an isolated capture group.
 * @returns {number|null}
 */
export function moneyToCents(input) {
  if (input == null) return null;
  const s = normalizeSpace(String(input)).replace(/^\$/, '').replace(/^USD\s*/i, '').trim();
  if (!/^\d{1,3}(,\d{3})*(\.\d{1,2})?$/.test(s) && !/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const plain = s.replace(/,/g, '');
  const [whole, frac = ''] = plain.split('.');
  const cents = frac.padEnd(2, '0');
  if (cents.length > 2) return null;
  const n = Number(whole) * 100 + Number(cents);
  return Number.isSafeInteger(n) ? n : null;
}

/** @returns {string|null} ISO `YYYY-MM-DD` */
export function toIsoDate(input) {
  if (input == null) return null;
  const s = normalizeSpace(String(input)).replace(/,/g, ' ');
  let y;
  let m;
  let d;

  let hit = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (hit) [, y, m, d] = hit;

  if (!hit) {
    hit = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (hit) [, m, d, y] = hit;
  }
  if (!hit) {
    hit = /^([A-Za-z]{3,9})\s+(\d{1,2})\s+(\d{4})$/.exec(s);
    if (hit) {
      const mon = MONTHS[hit[1].slice(0, 3).toLowerCase()];
      if (!mon) return null;
      m = mon;
      d = hit[2];
      y = hit[3];
    }
  }
  if (!hit) return null;

  const yi = Number(y);
  const mi = Number(m);
  const di = Number(d);
  if (mi < 1 || mi > 12 || di < 1 || di > 31 || yi < 2000 || yi > 2100) return null;
  // Reject dates that do not round-trip (e.g. Feb 30).
  const probe = new Date(Date.UTC(yi, mi - 1, di));
  if (probe.getUTCFullYear() !== yi || probe.getUTCMonth() !== mi - 1 || probe.getUTCDate() !== di) {
    return null;
  }
  return `${yi}-${String(mi).padStart(2, '0')}-${String(di).padStart(2, '0')}`;
}

/**
 * Find the value for `Label:` in a line array. Handles both layouts seen in real
 * receipts: value on the same line (PG&E) and value in the next cell (SCMU).
 *
 * @param {string[]} lines
 * @param {string} label
 * @param {{all?: boolean, accept?: (v: string) => boolean}} [opts]
 * @returns {string|string[]|null}
 */
export function labelledValue(lines, label, opts = {}) {
  const want = label.toLowerCase().replace(/:$/, '');
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^(.*?):\s*(.*)$/.exec(line);
    if (!m) continue;
    if (m[1].trim().toLowerCase() !== want) continue;

    let value = m[2].trim();
    if (!value) {
      // Value lives in the following cell; skip blanks defensively.
      for (let j = i + 1; j < lines.length && j <= i + 2; j++) {
        if (lines[j]) {
          value = lines[j].trim();
          break;
        }
      }
    }
    if (!value) continue;
    if (opts.accept && !opts.accept(value)) continue;
    if (!opts.all) return value;
    found.push(value);
  }
  return opts.all ? found : null;
}

/** True when a value looks like a masked identifier (`****5200`). */
export function isMasked(v) {
  return /[*x]{2,}/i.test(v);
}

/**
 * Reduce an identifier to something safe to show. Already-masked values pass
 * through; clear values keep only their last 3 characters.
 */
export function maskRef(v) {
  if (v == null) return null;
  const s = normalizeSpace(String(v));
  if (!s) return null;
  if (isMasked(s)) return s;
  if (s.length <= 3) return '…' + s;
  return '…' + s.slice(-3);
}

/** Extract an email address from a From header value. */
export function addressOf(headerValue) {
  if (!headerValue) return null;
  const angle = /<([^>]+)>/.exec(headerValue);
  const raw = (angle ? angle[1] : headerValue).trim();
  const m = /[^\s<>@]+@[^\s<>@]+/.exec(raw);
  return m ? m[0].toLowerCase() : null;
}

export function domainOf(address) {
  if (!address) return null;
  const at = address.lastIndexOf('@');
  return at === -1 ? null : address.slice(at + 1).toLowerCase();
}

/**
 * Every email address in a header value, lowercased and de-duplicated.
 *
 * Used to work out which *bill* a receipt belongs to: two people can have a
 * Sunrun account, and the only thing distinguishing their receipts is who the
 * biller addressed it to.
 */
export function addressesOf(headerValue) {
  if (!headerValue) return [];
  const found = String(headerValue).match(/[^\s<>@,;"']+@[^\s<>@,;"']+\.[A-Za-z]{2,}/g) || [];
  return [...new Set(found.map((a) => a.toLowerCase()))];
}

/**
 * `john.smith+bills@gmail.com` -> `john.smith@gmail.com`.
 *
 * Forwarding setups routinely add a plus tag, so the untagged form is offered
 * as an additional candidate when matching a bill. Dot-insensitivity (a Gmail
 * quirk) is deliberately NOT emulated: it is provider-specific, and silently
 * treating two different-looking addresses as one is the sort of helpfulness
 * that misattributes a bill.
 */
export function stripPlusTag(address) {
  const m = /^([^+@]+)\+[^@]*(@.+)$/.exec(String(address || ''));
  return m ? `${m[1]}${m[2]}` : null;
}

/**
 * Candidate recipient addresses for bill lookup, most trustworthy first.
 *
 * `To`/`Cc` come from the biller and are normally covered by its DKIM
 * signature. `Delivered-To` and the `X-*` variants are added by forwarders and
 * are NOT signed, so they are corroborating only — which is acceptable here
 * because these values merely select a configured bill row; they cannot
 * introduce a destination of their own.
 */
export function recipientCandidates(headers, envelopeTo = null) {
  const names = ['to', 'cc', 'delivered-to', 'x-forwarded-to', 'x-original-to', 'envelope-to'];
  const out = [];
  const push = (addr) => {
    if (addr && !out.includes(addr)) out.push(addr);
  };
  if (envelopeTo) push(String(envelopeTo).toLowerCase());
  for (const name of names) {
    for (const value of headers.getAll(name)) {
      for (const addr of addressesOf(value)) push(addr);
    }
  }
  for (const addr of [...out]) push(stripPlusTag(addr));
  return out;
}
