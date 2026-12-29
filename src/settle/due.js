/**
 * settle/due — the daily cron.
 *
 * Advance-notice billers (Sunrun) say "we will withdraw $X on 12/1" and send
 * nothing when the ACH actually lands. This runs on the morning OF that date
 * and publishes the payment request, with an instruction to confirm in the
 * biller's own portal first.
 *
 * Asking on the day is safe because the request repeats: if the charge has not
 * posted yet the btc_payer simply does not pay, and the daily reminder asks
 * again tomorrow (see settle/reminders.js).
 *
 * The human stays the gate. The system never concludes the charge happened —
 * it asks at the right moment, and the btc_payer looks, then approves in their
 * own wallet or doesn't.
 *
 * ## Failure handling
 *
 * A check is marked `fired` only once its notification actually went out. If
 * anything fails — no bill, rate outage, no addresses left — the row stays
 * pending and tomorrow retries. Address allocation is keyed on the check id, so
 * a retry re-presents the SAME address instead of consuming another. After ten
 * attempts the row is abandoned so an unfixable check stops nagging for ever.
 */
import { dueChecks, markChecked } from '../store/checks.js';
import { findBill, allocateAddress } from '../store/bills.js';
import { fetchSpotRate } from '../rates/spot.js';
import { quoteAmount, attachPaymentUri, attachLightningInvoice, QUOTE_STATUS } from './quote.js';
import { fetchInvoice } from './lnurl.js';
import { sendDueCheckNotification } from '../notify/ntfy.js';
import { openSettlement } from '../store/settlements.js';
import { routeById, routesFor } from '../registry/routes.js';
import { OUTCOMES } from '../ingest/classify.js';

/**
 * Adapt a scheduled check into the shape `quoteAmount` consumes.
 *
 * `quoteAmount` reads only the outcome and the charged amount, and deliberately
 * refuses anything that is not a `trigger`. A due check IS the authenticated,
 * dedupable settlement event for this biller — the authentication happened when
 * the DKIM-signed notice arrived, and the dedupe key is the check's own row id,
 * which is unique by construction.
 */
function asTrigger(check) {
  return {
    outcome: OUTCOMES.TRIGGER,
    routeId: check.route_id,
    dedupeKey: `check:${check.id}`,
    facts: {
      biller_id: check.route_id,
      status: 'completed',
      total_charged_cents: check.cents,
      payment_date: check.scheduled_date,
      confirmation_id: null,
    },
  };
}

/**
 * @param {object} env Worker bindings
 * @param {{db?: object, now?: () => Date, rate?: object, fetchImpl?: Function,
 *          log?: Function, limit?: number}} [deps]
 */
export async function runDueChecks(env = {}, deps = {}) {
  const log = deps.log || (() => {});
  const db = deps.db ?? env.DB ?? null;
  const now = deps.now ? deps.now() : new Date();
  // The cron must run after local midnight for "the day after" to mean what a
  // human means by it. See the crons entry in wrangler.toml.
  const today = now.toISOString().slice(0, 10);

  const due = await dueChecks(db, today, { limit: deps.limit ?? 25 });
  if (!due.ok) {
    log('due_checks_unavailable', { reason: due.reason });
    return { ok: false, reason: due.reason, fired: 0, skipped: 0, failed: 0, results: [] };
  }
  if (!due.rows.length) return { ok: true, today, fired: 0, skipped: 0, failed: 0, results: [] };

  const routes = routesFor(env);
  // One rate for the whole run: these are all priced at the same moment, and it
  // keeps a batch from making N calls to a third party.
  let rate = deps.rate ?? null;
  const results = [];

  for (const check of due.rows) {
    const route = routeById(check.route_id, routes);
    let quote = null;
    let error = null;

    const found = await findBill(db, {
      routeId: check.route_id,
      recipients: [check.recipient_email].filter(Boolean),
    });

    if (!found.ok) {
      quote = quoteAmount(asTrigger(check), env, { bill: null, billError: found.reason, rate: null });
      error = found.reason;
    } else {
      if (!rate) rate = await fetchSpotRate(env, { fetchImpl: deps.fetchImpl });
      const priced = quoteAmount(asTrigger(check), env, { bill: found.bill, rate });
      if (priced.status !== QUOTE_STATUS.OK) {
        quote = priced;
        error = priced.status;
      } else {
        if (found.bill.ln_address) {
          // Lightning: fetch an invoice rather than spending an address.
          const fetched = await fetchInvoice(found.bill.ln_address, priced.sats, {
            fetchImpl: deps.fetchImpl,
          });
          quote = attachLightningInvoice(priced, fetched);
        } else {
          // Only now is an address spent. Keyed on the check id, so a retry
          // after a failed send re-presents the same one.
          const allocation = await allocateAddress(db, {
            billId: found.bill.id,
            dedupeKey: `check:${check.id}`,
          });
          quote = attachPaymentUri(priced, allocation, asTrigger(check));
        }
        if (quote.status !== QUOTE_STATUS.OK) error = quote.status;
      }
    }

    // The settlement is what the mark-paid link points at, and what makes the
    // daily reminder possible. Keyed on the check id, so a check re-fired after
    // a failed send reuses the same settlement and the same link.
    let settlement = null;
    if (quote?.status === QUOTE_STATUS.OK) {
      const opened = await openSettlement(db, {
        settleKey: `check:${check.id}`,
        source: 'scheduled_check',
        routeId: check.route_id,
        billId: quote.billId,
        cents: quote.cents,
        sats: quote.sats,
        rateUsd: quote.rate?.usdPerBtc ?? null,
        rateSource: quote.rate?.source ?? null,
        rail: quote.rail,
        address: quote.address,
        addressPosition: quote.addressPosition,
        uri: quote.uri,
        chargedOn: check.scheduled_date,
        // Stamped with THIS run's date, so a check fired this morning cannot
        // also be reminded about this morning.
      }, { now: () => now });
      settlement = opened.ok ? opened.settlement : null;
      if (!opened.ok) error = opened.reason;
    }

    const notification = await sendDueCheckNotification(
      { check, quote, route, env, settlement },
      { fetchImpl: deps.fetchImpl },
    );

    // Fired means the human was actually told. A quote that refused still
    // counts as fired if the notification carrying that refusal went out —
    // otherwise an unconfigured bill would retry daily AND re-notify daily.
    //
    // `skipped` means notifications are switched off by configuration (empty
    // NTFY_URL). The work still happened — the settlement exists and an address
    // was consumed — so re-firing daily would only churn.
    const delivered = Boolean(notification.notified);
    const skipped = Boolean(notification.skipped);
    const outcome = await markChecked(db, check.id, {
      fired: delivered || skipped,
      error: delivered || skipped ? null : notification.error || error,
      now: now.toISOString(),
    });

    const summary = {
      id: check.id,
      routeId: check.route_id,
      billId: quote?.billId ?? null,
      dueOn: check.due_on,
      quoteStatus: quote?.status ?? null,
      sats: quote?.sats ?? null,
      address: quote?.address ?? null,
      notified: delivered,
      skipped,
      error: delivered || skipped ? null : notification.error || error,
      status: outcome.status,
      settlementId: settlement?.id ?? null,
    };
    // The full quote and the check row ride along for callers that want to
    // re-render what was sent (scripts/replay.mjs). Kept out of the log line,
    // which stays a flat summary.
    results.push({ ...summary, quote, check, route, settlement });

    log('due_check', summary);
  }

  return {
    ok: true,
    today,
    fired: results.filter((r) => r.notified).length,
    skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => !r.notified && !r.skipped).length,
    results,
  };
}
