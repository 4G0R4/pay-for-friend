/**
 * settle/quote — PURE. Turns an authenticated receipt plus a spot rate into a
 * payment request, or into a stated reason there isn't one.
 *
 * Holds no key, touches no network, reads no clock and no database. Every input
 * arrives as an argument.
 *
 * ## Two steps, in this order, for a reason
 *
 *   1. `quoteAmount`      receipt + rate + policy -> sats, or a refusal
 *   2. `attachPaymentUri` sats + an allocated address -> `bitcoin:` URI
 *
 * An address is a consumable: allocating one marks it spent for ever. So the
 * amount is computed and bounds-checked FIRST, and the caller only allocates an
 * address once step 1 has succeeded. A failed rate fetch therefore costs
 * nothing, where the reverse order would silently burn an address per failure.
 *
 * ## What this must never do
 *
 * Guess. Every refusal below is a case where a plausible-looking number could
 * be produced but would be wrong, and a wrong number here is a wrong amount of
 * bitcoin. A refusal costs one notification that says why; a guess costs money.
 */
import { buildBip21, formatBtc, formatSats, SATS_PER_BTC } from './bip21.js';
import { OUTCOMES } from '../ingest/classify.js';

export const QUOTE_STATUS = Object.freeze({
  OK: 'ok',
  NO_INVOICE: 'lightning_invoice_unavailable',
  NOT_A_TRIGGER: 'not_a_trigger',
  NO_DB: 'no_d1_binding',
  NO_BILL: 'no_bill_for_recipient',
  AMBIGUOUS_BILL: 'ambiguous_bill_for_recipient',
  NO_RECIPIENT: 'no_recipient_on_message',
  NO_AMOUNT: 'no_amount_in_receipt',
  NO_RATE: 'no_rate',
  BELOW_MIN: 'below_min_settlement_sats',
  OVER_MAX: 'over_max_settlement_sats',
  LIST_EXHAUSTED: 'address_list_exhausted',
  BAD_ADDRESS: 'invalid_address',
  ALLOCATION_FAILED: 'address_allocation_failed',
  BAD_URI: 'uri_construction_failed',
});

/** Dust: outputs this small are uneconomic to spend and some wallets refuse them. */
export const DEFAULT_MIN_SATS = 1_000;
/**
 * Lightning has no dust limit — it moves a single satoshi happily — so the
 * on-chain floor must not apply to it. The provider's own `minSendable` is the
 * real constraint and is checked when the invoice is fetched.
 */
export const DEFAULT_MIN_LN_SATS = 1;
/**
 * Backstop against a mangled or manipulated rate. At plausible prices a US
 * household bill is far under 0.01 BTC, so 0.05 BTC leaves generous headroom
 * while making an absurd request impossible.
 */
export const DEFAULT_MAX_SATS = 5_000_000;
export const DEFAULT_SPREAD_BPS = 200; // 2%
export const DEFAULT_SPREAD_FAVOURS = 'btc_payer';

/**
 * An env var that is unset, empty or unparseable falls back to the default.
 *
 * The blank check is load-bearing: `Number('')` is 0, not NaN, so without it an
 * unset MAX_SETTLEMENT_SATS would resolve to a cap of zero and refuse every
 * payment request with `over_max_settlement_sats`.
 */
function intFromEnv(value, fallback) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

/**
 * Settlement policy, resolved from env with per-bill overrides.
 *
 * The spread direction is a named party rather than a signed number because a
 * sign convention in a config file is a bug waiting to happen: nobody can tell
 * from `-200` who benefits.
 *
 * @param {object} env
 * @param {object|null} bill row from the `bills` table
 */
export function resolvePolicy(env = {}, bill = null) {
  const favours =
    bill?.spread_favours || String(env.SPREAD_FAVOURS || '').trim() || DEFAULT_SPREAD_FAVOURS;
  return {
    spreadBps:
      bill?.spread_bps != null
        ? Math.trunc(Number(bill.spread_bps))
        : intFromEnv(env.SPREAD_BPS, DEFAULT_SPREAD_BPS),
    spreadFavours: favours === 'proxy_payer' ? 'proxy_payer' : 'btc_payer',
    // Which floor applies depends on the rail, so both are resolved and the
    // caller picks. A bill with an ln_address never pays on-chain.
    minSats: bill?.ln_address
      ? intFromEnv(env.MIN_LN_SETTLEMENT_SATS, DEFAULT_MIN_LN_SATS)
      : intFromEnv(env.MIN_SETTLEMENT_SATS, DEFAULT_MIN_SATS),
    maxSats: intFromEnv(env.MAX_SETTLEMENT_SATS, DEFAULT_MAX_SATS),
    rail: bill?.ln_address ? 'lightning' : 'onchain',
  };
}

/**
 * USD cents -> sats at a given rate, with the spread applied in the stated
 * party's favour.
 *
 * Rounding follows the spread: the party the spread favours also receives the
 * fraction of a sat, so the direction cannot be quietly reversed by rounding on
 * a small bill.
 */
export function satsFor(cents, usdPerBtc, { spreadBps, spreadFavours }) {
  if (!Number.isFinite(cents) || cents <= 0) return null;
  if (!Number.isFinite(usdPerBtc) || usdPerBtc <= 0) return null;
  // cents * 1e6 / rate == (cents / 100) / rate * 1e8, without dividing first and
  // losing precision. Max magnitude ~1e11, well inside a double.
  const base = (cents * 1_000_000) / usdPerBtc;
  const factor = spreadBps / 10_000;
  const adjusted = spreadFavours === 'proxy_payer' ? base * (1 + factor) : base * (1 - factor);
  const sats = spreadFavours === 'proxy_payer' ? Math.ceil(adjusted) : Math.floor(adjusted);
  return Number.isFinite(sats) && sats > 0 ? sats : null;
}

/**
 * Step 1: how much bitcoin, if any. Consumes nothing.
 *
 * @param {object} result ingest/classify result
 * @param {object} env
 * @param {{bill?: object|null, billError?: string|null,
 *          rate?: {ok: boolean, usdPerBtc?: number, source?: string, asOf?: string, error?: string}|null}} ctx
 * @returns {{status: string, sats: number|null, btc: string|null, satsDisplay: string|null,
 *            cents: number|null, billId: string|null, bill: object|null, rate: object|null,
 *            policy: object}}
 */
export function quoteAmount(result, env = {}, ctx = {}) {
  const { bill = null, billError = null, rate = null } = ctx;
  const policy = resolvePolicy(env, bill);
  const rateOut = rate?.ok
    ? { usdPerBtc: rate.usdPerBtc, source: rate.source, asOf: rate.asOf }
    : null;

  const base = {
    sats: null,
    btc: null,
    satsDisplay: null,
    cents: result?.facts?.total_charged_cents ?? null,
    billId: bill?.id ?? null,
    bill,
    rail: bill?.ln_address ? 'lightning' : 'onchain',
    lnAddress: bill?.ln_address ?? null,
    rate: rateOut,
    policy,
    address: null,
    addressPosition: null,
    remaining: null,
    isLast: false,
    replay: false,
    uri: null,
  };
  const refuse = (status, extra = {}) => ({ ...base, status, ...extra });

  // Only a `trigger` may ever lead to a payment request. Everything else is a
  // receipt a human still has to look at.
  if (result?.outcome !== OUTCOMES.TRIGGER) return refuse(QUOTE_STATUS.NOT_A_TRIGGER);

  if (!bill) {
    const map = {
      no_d1_binding: QUOTE_STATUS.NO_DB,
      no_recipient_on_message: QUOTE_STATUS.NO_RECIPIENT,
      ambiguous_bill_for_recipient: QUOTE_STATUS.AMBIGUOUS_BILL,
    };
    return refuse(map[billError] || QUOTE_STATUS.NO_BILL, { billError });
  }

  const cents = result.facts?.total_charged_cents;
  if (!Number.isFinite(cents) || cents <= 0) return refuse(QUOTE_STATUS.NO_AMOUNT);

  if (!rate?.ok || !Number.isFinite(rate.usdPerBtc)) {
    return refuse(QUOTE_STATUS.NO_RATE, { rateError: rate?.error ?? 'no_rate_fetched' });
  }

  const sats = satsFor(cents, rate.usdPerBtc, policy);
  if (sats == null) return refuse(QUOTE_STATUS.NO_RATE, { rateError: 'rate_arithmetic_failed' });

  const priced = {
    ...base,
    sats,
    btc: formatBtc(sats),
    satsDisplay: formatSats(sats),
  };

  // Bounds BEFORE an address is spent. A rate off by three orders of magnitude
  // must cost a notification, not an address.
  if (sats < policy.minSats) return { ...priced, status: QUOTE_STATUS.BELOW_MIN };
  if (sats > policy.maxSats) return { ...priced, status: QUOTE_STATUS.OVER_MAX };

  return { ...priced, status: QUOTE_STATUS.OK };
}

/**
 * Step 2: bind the priced quote to an allocated address and build the URI.
 *
 * @param {object} quote the OK result of quoteAmount
 * @param {object} allocation the result of store/bills allocateAddress
 * @param {object} result ingest/classify result, for the URI's human label
 */
export function attachPaymentUri(quote, allocation, result = {}) {
  if (quote?.status !== QUOTE_STATUS.OK) return quote;

  if (!allocation?.ok) {
    const map = {
      address_list_exhausted: QUOTE_STATUS.LIST_EXHAUSTED,
      invalid_address_in_db: QUOTE_STATUS.BAD_ADDRESS,
      no_d1_binding: QUOTE_STATUS.NO_DB,
    };
    return {
      ...quote,
      status: map[allocation?.reason] || QUOTE_STATUS.ALLOCATION_FAILED,
      allocationError: allocation?.reason ?? 'no_allocation',
      remaining: allocation?.remaining ?? null,
      uri: null,
    };
  }

  const built = buildBip21({
    address: allocation.address,
    sats: quote.sats,
    // Advisory only — most wallets ignore both. Nothing the payer must read
    // lives here; the notification body carries that.
    label: `${quote.bill?.proxy_payer || 'proxy'} via pay-for-a-friend`,
    message: `${result.routeId || 'bill'} ${(quote.cents / 100).toFixed(2)} USD${
      result.facts?.confirmation_id ? ` conf ${result.facts.confirmation_id}` : ''
    }`,
  });

  const bound = {
    ...quote,
    address: allocation.address,
    addressPosition: allocation.position,
    remaining: allocation.remaining,
    isLast: Boolean(allocation.isLast),
    replay: Boolean(allocation.replay),
  };

  if (!built.ok) {
    return { ...bound, status: QUOTE_STATUS.BAD_URI, uriError: built.reason, uri: null };
  }
  return { ...bound, uri: built.uri };
}

/**
 * Step 2, Lightning: bind the priced quote to a fetched BOLT11 invoice.
 *
 * The on-chain counterpart, attachPaymentUri, allocates an address — a
 * consumable, spent once and recorded. Lightning has nothing to allocate: the
 * destination is the bill's Lightning Address, reused every month. What it has
 * instead is an invoice that EXPIRES, which is why this is called again on
 * every reminder with a fresh one, for the same frozen `sats`.
 *
 * @param {object} quote the OK result of quoteAmount
 * @param {object} fetched the result of settle/lnurl fetchInvoice
 */
export function attachLightningInvoice(quote, fetched) {
  if (quote?.status !== QUOTE_STATUS.OK) return quote;

  if (!fetched?.ok) {
    return {
      ...quote,
      status: QUOTE_STATUS.NO_INVOICE,
      invoiceError: fetched?.reason ?? 'no_invoice',
      uri: null,
    };
  }

  return {
    ...quote,
    rail: 'lightning',
    // `address` is the destination on both rails: a bech32 address on-chain,
    // the Lightning Address here. Keeping one field means every consumer —
    // notification, settlement row, dashboard — needs no rail-specific branch
    // just to say where the money goes.
    address: fetched.address,
    addressPosition: null,
    remaining: null,
    isLast: false,
    invoice: fetched.invoice,
    uri: `lightning:${fetched.invoice}`,
  };
}

export { SATS_PER_BTC, formatBtc, formatSats };
