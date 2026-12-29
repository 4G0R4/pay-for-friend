/**
 * settle/bip21 — PURE construction of a `bitcoin:` payment URI.
 *
 * This module is the entire "payment request" surface of the system. It takes a
 * verified address and an integer sats amount and produces a string. It holds
 * no key, signs nothing, and cannot broadcast: the btc_payer's own wallet does
 * all of that after they tap the URI and approve it.
 *
 * BIP-21 details that are easy to get wrong:
 *  - `amount` is denominated in BTC, not sats, as a plain decimal. Scientific
 *    notation is not accepted by wallets, so Number#toString is never used on a
 *    small value (1e-7) — the string is assembled from the integer instead.
 *  - `label` and `message` are advisory. Many wallets ignore them, so nothing
 *    the payer must read may live there; the ntfy body carries that.
 *  - `req-` prefixed parameters MUST be understood by the wallet or it has to
 *    refuse the URI. We never emit one.
 */
import { verifyAddress } from './address.js';

export const SATS_PER_BTC = 100_000_000;

/**
 * Integer sats -> BTC decimal string, exact, never exponential.
 * 779612 -> "0.00779612", 100000000 -> "1", 10 -> "0.0000001"
 */
export function formatBtc(sats) {
  if (!Number.isInteger(sats) || sats < 0) return null;
  const whole = Math.floor(sats / SATS_PER_BTC);
  const frac = String(sats % SATS_PER_BTC).padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

/** 779612 -> "779,612". Display only. */
export function formatSats(sats) {
  if (!Number.isInteger(sats)) return null;
  return String(sats).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Percent-encode for a BIP-21 query value.
 *
 * encodeURIComponent leaves !'()* alone, which is legal in a query but noisy in
 * a URI a human may have to compare by eye, so they are escaped too.
 */
function encodeValue(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * @param {{address: string, sats?: number|null, label?: string|null, message?: string|null}} input
 * @returns {{ok: true, uri: string, btc: string}|{ok: false, reason: string}}
 */
export function buildBip21({ address, sats = null, label = null, message = null }) {
  const verified = verifyAddress(address);
  if (!verified.ok) return { ok: false, reason: `address:${verified.reason}` };

  // The scheme is case-insensitive but the address must be lowercase bech32:
  // an uppercase address is valid per BIP-173 yet renders a long ugly URI and
  // trips some older parsers.
  const params = [];
  if (sats != null) {
    const btc = formatBtc(sats);
    if (btc == null) return { ok: false, reason: 'amount_not_integer_sats' };
    if (sats === 0) return { ok: false, reason: 'amount_zero' };
    params.push(`amount=${btc}`);
  }
  if (label) params.push(`label=${encodeValue(label)}`);
  if (message) params.push(`message=${encodeValue(message)}`);

  const uri = `bitcoin:${address.toLowerCase()}${params.length ? `?${params.join('&')}` : ''}`;

  // Defence in depth for the ntfy Click header: a URI is NEVER truncated or
  // character-substituted to make it fit, because either would silently alter
  // the destination address. If it is not clean ASCII, there is no URI.
  if (!/^[\x21-\x7e]+$/.test(uri)) return { ok: false, reason: 'uri_not_printable_ascii' };

  return { ok: true, uri, btc: formatBtc(sats ?? 0) };
}
