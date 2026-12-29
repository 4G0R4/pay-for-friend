/**
 * rates/spot — the one network call this feature makes.
 *
 * Read-only, unauthenticated, and deliberately boring: a single public spot
 * endpoint, a short timeout, and a plausibility band. It is called ONLY for a
 * `trigger`, never for `ignored` mail — the routed address is public, so
 * fetching a rate for unmatched mail would let anyone make this Worker hammer a
 * third-party API on demand.
 *
 * Whoever supplies the rate decides how much bitcoin is requested, so the rate,
 * its source and its timestamp are carried through into the notification and
 * the audit row. The btc_payer sees the arithmetic and can refuse it. The hard
 * backstop is MAX_SETTLEMENT_SATS in settle/quote.js, which bounds the damage a
 * wrong rate can do regardless of where it came from.
 *
 * A failure is never fatal and never a guess: the quote comes back `no_rate`,
 * the notification says so and carries no payment URI, and the ingest decision
 * stands untouched.
 */

/** Sanity band for a BTC/USD price. Catches a mangled response or a wrong pair. */
export const MIN_PLAUSIBLE_USD = 1_000;
export const MAX_PLAUSIBLE_USD = 10_000_000;

const TIMEOUT_MS = 5_000;

/**
 * Supported sources. Each is a URL plus a pure extractor, so adding one is data
 * rather than a new branch in shared code.
 */
export const SOURCES = Object.freeze({
  coinbase: {
    url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot',
    extract: (json) => Number(json?.data?.amount),
  },
  kraken: {
    url: 'https://api.kraken.com/0/public/Ticker?pair=XBTUSD',
    extract: (json) => Number(json?.result?.XXBTZUSD?.c?.[0]),
  },
});

export const DEFAULT_SOURCE = 'coinbase';

/**
 * @param {object} env
 * @param {{fetchImpl?: Function, now?: () => Date}} [deps]
 * @returns {Promise<{ok: true, usdPerBtc: number, source: string, asOf: string}
 *                 | {ok: false, source: string, error: string}>}
 */
export async function fetchSpotRate(env = {}, deps = {}) {
  const name = (String(env.RATE_SOURCE || '').trim() || DEFAULT_SOURCE).toLowerCase();
  const source = SOURCES[name];
  if (!source) return { ok: false, source: name, error: 'unknown_rate_source' };

  const doFetch = deps.fetchImpl || globalThis.fetch;
  const asOf = (deps.now ? deps.now() : new Date()).toISOString();

  try {
    const res = await doFetch(source.url, {
      headers: { Accept: 'application/json' },
      // Without a timeout a hung upstream would hold the Email Worker open for
      // the full invocation budget.
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, source: name, error: `http_${res.status}` };

    const json = await res.json();
    const usdPerBtc = source.extract(json);
    if (!Number.isFinite(usdPerBtc) || usdPerBtc <= 0) {
      return { ok: false, source: name, error: 'unparseable_rate' };
    }
    if (usdPerBtc < MIN_PLAUSIBLE_USD || usdPerBtc > MAX_PLAUSIBLE_USD) {
      return { ok: false, source: name, error: `implausible_rate:${usdPerBtc}` };
    }
    return { ok: true, usdPerBtc, source: name, asOf };
  } catch (err) {
    return { ok: false, source: name, error: String((err && err.message) || err) };
  }
}
