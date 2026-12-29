/**
 * settle/lnurl — fetches a BOLT11 invoice for a Lightning Address.
 *
 * Two read-only HTTPS calls, per LUD-16 then LUD-06:
 *
 *   1. GET https://<domain>/.well-known/lnurlp/<user>
 *        -> { callback, minSendable, maxSendable, metadata, tag: "payRequest" }
 *   2. GET <callback>?amount=<millisats>
 *        -> { pr: "lnbc…" }
 *
 * The invoice is what makes the amount PREFILLED on the payer's phone. A bare
 * Lightning Address or LNURL opens a wallet with an empty amount field, which
 * is the thing this exists to avoid.
 *
 * ## The check that matters
 *
 * LUD-06 assigns one job to the paying wallet: confirm the returned invoice
 * asks for the amount that was requested. Here the WORKER does the round trip,
 * so the Worker must do that check — otherwise a compromised or hostile LNURL
 * endpoint could return an invoice for any sum and it would reach the phone
 * looking authoritative. See settle/bolt11.js.
 *
 * ## Never throws, always fails closed
 *
 * Every failure returns `{ok: false, reason}`. No invoice means no payment
 * request and a notification that says why — never a stale invoice, never a
 * guessed amount.
 */
import { parseLnAddress } from './lnaddress.js';
import { invoiceMatches } from './bolt11.js';

const TIMEOUT_MS = 6_000;
/** An LNURL response is small; anything larger is not one. */
const MAX_BYTES = 64 * 1024;

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return { ok: false, reason: `http_${res.status}` };
  const text = (await res.text()).slice(0, MAX_BYTES);
  try {
    return { ok: true, json: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'unparseable_json' };
  }
}

/**
 * The callback URL comes out of the LNURL response, so it is checked before
 * being fetched. LUD-06 does not require it to share the address's origin and
 * real providers do use a separate host, so same-origin is not enforced — https
 * is, and so is the absence of credentials or a custom port.
 */
function usableCallback(callback) {
  let url;
  try {
    url = new URL(String(callback));
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  return url;
}

/**
 * @param {string} lnAddress e.g. 'paulo@walletofsatoshi.com'
 * @param {number} sats whole satoshis
 * @param {{fetchImpl?: Function}} [deps]
 * @returns {Promise<{ok: true, invoice: string, address: string, domain: string,
 *                    minSats: number, maxSats: number}
 *                 | {ok: false, reason: string}>}
 */
export async function fetchInvoice(lnAddress, sats, deps = {}) {
  const parsed = parseLnAddress(lnAddress);
  if (!parsed.ok) return { ok: false, reason: `ln_address_${parsed.reason}` };
  if (!Number.isSafeInteger(sats) || sats <= 0) return { ok: false, reason: 'bad_sats' };

  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const msat = sats * 1000;

  try {
    const first = await getJson(parsed.url, fetchImpl);
    if (!first.ok) return { ok: false, reason: `lnurlp_${first.reason}` };
    const params = first.json;

    // Providers report their own failures in-band, with HTTP 200.
    if (params?.status === 'ERROR') {
      return { ok: false, reason: `lnurlp_error:${String(params.reason || '').slice(0, 80)}` };
    }
    if (params?.tag !== 'payRequest') return { ok: false, reason: 'lnurlp_not_pay_request' };

    const minSendable = Number(params.minSendable);
    const maxSendable = Number(params.maxSendable);
    if (!Number.isFinite(minSendable) || !Number.isFinite(maxSendable)) {
      return { ok: false, reason: 'lnurlp_bad_limits' };
    }
    // Asking outside the advertised range would be refused at the callback, so
    // say so here where the reason can be specific.
    if (msat < minSendable) {
      return { ok: false, reason: `below_min_sendable:${Math.ceil(minSendable / 1000)}_sats` };
    }
    if (msat > maxSendable) {
      return { ok: false, reason: `above_max_sendable:${Math.floor(maxSendable / 1000)}_sats` };
    }

    const callback = usableCallback(params.callback);
    if (!callback) return { ok: false, reason: 'lnurlp_bad_callback' };
    callback.searchParams.set('amount', String(msat));

    const second = await getJson(callback.toString(), fetchImpl);
    if (!second.ok) return { ok: false, reason: `callback_${second.reason}` };
    const payload = second.json;
    if (payload?.status === 'ERROR') {
      return { ok: false, reason: `callback_error:${String(payload.reason || '').slice(0, 80)}` };
    }

    const invoice = typeof payload?.pr === 'string' ? payload.pr.trim().toLowerCase() : '';
    if (!invoice) return { ok: false, reason: 'callback_no_invoice' };

    // The gate. Mainnet, and exactly the amount asked for.
    const verdict = invoiceMatches(invoice, sats);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };

    return {
      ok: true,
      invoice,
      address: parsed.address,
      domain: parsed.domain,
      minSats: Math.ceil(minSendable / 1000),
      maxSats: Math.floor(maxSendable / 1000),
    };
  } catch (err) {
    return { ok: false, reason: `fetch_failed:${String((err && err.message) || err).slice(0, 80)}` };
  }
}

/** `lightning:<bolt11>` — the URI a wallet opens with the amount prefilled. */
export function lightningUri(invoice) {
  return invoice ? `lightning:${invoice}` : null;
}
