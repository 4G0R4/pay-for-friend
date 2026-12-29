/**
 * settle/bolt11 — PURE. Reads the amount and network out of a BOLT11 invoice.
 *
 * Why this exists
 * ---------------
 * LUD-06 step 6 puts one check on the paying wallet: "the wallet checks that
 * the invoice amount matches the amount the user specified". Here the WORKER
 * performs the LNURL round trip, so the Worker has to perform that check —
 * otherwise a compromised or hostile LNURL endpoint could return an invoice for
 * any sum at all and it would arrive on the phone looking authoritative.
 *
 * Only the human-readable part is parsed. The amount lives there, so the whole
 * tagged-field section can be ignored: `lnbc4249110n1...` is 4,249,110 nano-BTC
 * = 424,911 sats. No signature is verified and nothing is decoded that could
 * require key material.
 */
import { verifyBech32Checksum } from './address.js';

/** Millisatoshis per unit of each BOLT11 multiplier. 1 BTC = 1e11 msat. */
const MULTIPLIER_MSAT = {
  m: 100_000_000, // milli, 1e-3 BTC
  u: 100_000, // micro, 1e-6 BTC
  n: 100, // nano,  1e-9 BTC
  p: 0.1, // pico,  1e-12 BTC — must land on a whole msat
};

const BTC_MSAT = 100_000_000_000;

/** Network prefixes. Anything but mainnet is refused for a real payment. */
const NETWORKS = { bc: 'mainnet', tb: 'testnet', bcrt: 'regtest', sb: 'signet', tbs: 'signet' };

/**
 * @param {string} invoice a BOLT11 payment request
 * @returns {{ok: true, network: string, msat: number|null, sats: number|null}
 *          | {ok: false, reason: string}}
 */
export function parseInvoice(invoice) {
  if (typeof invoice !== 'string' || !invoice) return { ok: false, reason: 'not_a_string' };
  const raw = invoice.trim();
  // Mixed case is invalid bech32 and would break the checksum.
  if (/[a-z]/.test(raw) && /[A-Z]/.test(raw)) return { ok: false, reason: 'mixed_case' };
  const inv = raw.toLowerCase();

  // BOLT11 lifts bech32's 90-character limit, but a sane floor still applies.
  if (inv.length < 20 || inv.length > 2000) return { ok: false, reason: 'bad_length' };

  // The separator is the LAST '1': '1' is not in the bech32 data charset, so
  // amount digits in the human-readable part cannot be mistaken for it.
  const sep = inv.lastIndexOf('1');
  if (sep < 2) return { ok: false, reason: 'no_separator' };
  const hrp = inv.slice(0, sep);

  const m = /^ln(bcrt|tbs|bc|tb|sb)((\d+)([munp])?)?$/.exec(hrp);
  if (!m) return { ok: false, reason: 'bad_hrp' };
  const network = NETWORKS[m[1]];

  // An invoice with no amount is legal ("any amount") and useless here: the
  // whole point is a prefilled figure the payer only has to confirm.
  if (!m[2]) {
    if (!verifyBech32Checksum(inv)) return { ok: false, reason: 'bad_checksum' };
    return { ok: true, network, msat: null, sats: null };
  }

  const value = Number(m[3]);
  if (!Number.isSafeInteger(value) || value <= 0) return { ok: false, reason: 'bad_amount' };
  const unit = m[4];
  const msat = unit ? value * MULTIPLIER_MSAT[unit] : value * BTC_MSAT;
  if (!Number.isFinite(msat) || msat <= 0) return { ok: false, reason: 'bad_amount' };
  // `p` is finer than a millisatoshi, so it must be a multiple of 10.
  if (!Number.isInteger(msat)) return { ok: false, reason: 'amount_not_whole_msat' };

  if (!verifyBech32Checksum(inv)) return { ok: false, reason: 'bad_checksum' };

  return {
    ok: true,
    network,
    msat,
    // Satoshis only when the amount is a whole number of them. A sub-satoshi
    // invoice cannot be reconciled against a sats-denominated quote.
    sats: msat % 1000 === 0 ? msat / 1000 : null,
  };
}

/**
 * Does this invoice ask for exactly `sats` on mainnet?
 *
 * The gate between an LNURL response and the btc_payer's phone.
 *
 * @returns {{ok: true}|{ok: false, reason: string}}
 */
export function invoiceMatches(invoice, sats) {
  const parsed = parseInvoice(invoice);
  if (!parsed.ok) return { ok: false, reason: `invoice_${parsed.reason}` };
  if (parsed.network !== 'mainnet') return { ok: false, reason: `invoice_network_${parsed.network}` };
  if (parsed.sats == null) {
    return { ok: false, reason: parsed.msat == null ? 'invoice_has_no_amount' : 'invoice_sub_satoshi' };
  }
  if (parsed.sats !== sats) {
    return { ok: false, reason: `invoice_amount_mismatch:${parsed.sats}_not_${sats}` };
  }
  return { ok: true };
}
