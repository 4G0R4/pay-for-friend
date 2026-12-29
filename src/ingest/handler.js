/**
 * ingest/handler — the I/O edge. Reads the Email Worker message, delegates every
 * decision to the pure classifier, forwards a human-readable archive copy, and
 * persists ONLY the extracted facts.
 *
 * Deliberately never stores the raw message: these receipts carry the account
 * holder's full name, phone, email and masked bank account + routing numbers.
 * The archive copy goes to a human inbox; this internet-facing Worker keeps the
 * handful of fields it actually needs.
 */
import { classifyMessage, OUTCOMES } from './classify.js';
import { sendNotification } from '../notify/ntfy.js';
import { routesFor } from '../registry/routes.js';
import { fetchSpotRate } from '../rates/spot.js';
import { findBill, allocateAddress } from '../store/bills.js';
import { scheduleCheck } from '../store/checks.js';
import {
  quoteAmount,
  attachPaymentUri,
  attachLightningInvoice,
  QUOTE_STATUS,
} from '../settle/quote.js';
import { fetchInvoice } from '../settle/lnurl.js';
import { openSettlement } from '../store/settlements.js';

/** Cloudflare's own inbound limit; past this we cannot have a real receipt. */
export const MAX_RAW_BYTES = 25 * 1024 * 1024;

async function readRaw(message) {
  if (message.raw instanceof Uint8Array) return message.raw;
  const buf = await new Response(message.raw).arrayBuffer();
  return new Uint8Array(buf);
}

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}


/**
 * Compose the payment request for a `trigger`.
 *
 * Ordering is load-bearing. A bitcoin address is a consumable — allocating one
 * marks it spent for ever — so everything that can fail cheaply happens first:
 *
 *   1. look the bill up (read-only)
 *   2. fetch the rate (read-only, network)
 *   3. price it and check the bounds (pure)
 *   4. only now, allocate an address and build the URI
 *
 * Reversing 3 and 4 would burn an address on every rate outage.
 *
 * Returns a quote in every case, including `not_a_trigger`, so the notification
 * layer never has to distinguish "no quote" from "quote that refused".
 */
/**
 * Which configured bill this message belongs to.
 *
 * Resolved once, for ANY message that matched a biller route, and recorded on
 * the audit row whatever the outcome — a held receipt and an advance notice
 * belong to a bill just as much as a settled one does, and "which bill was
 * this?" is the first question asked of a row that did not settle.
 *
 * Skipped entirely when no route matched, so unmatched mail arriving at the
 * public address never costs a database read.
 *
 * @returns {Promise<{ok: boolean, bill?: object, reason?: string}|null>}
 */
async function resolveBill(result, env, deps = {}) {
  if (!result.routeId) return null;
  return findBill(deps.db ?? env.DB ?? null, {
    routeId: result.routeId,
    recipients: result.source?.recipients || [],
  });
}

async function buildPaymentRequest(result, env, deps = {}, found = null) {
  if (result.outcome !== OUTCOMES.TRIGGER) {
    return quoteAmount(result, env, { bill: null, rate: null });
  }

  const db = deps.db ?? env.DB ?? null;

  // No bill means no destination, so there is nothing a rate could be used for.
  // Skipping the fetch here also keeps unmatched traffic from reaching the rate
  // API at all.
  if (!found?.ok) {
    return quoteAmount(result, env, { bill: null, billError: found?.reason, rate: null });
  }

  const rate = deps.rate ?? (await fetchSpotRate(env, { fetchImpl: deps.fetchImpl }));
  const priced = quoteAmount(result, env, { bill: found.bill, rate });
  if (priced.status !== QUOTE_STATUS.OK) return priced;

  // Lightning: nothing to allocate, but an invoice to fetch. The destination is
  // the bill's Lightning Address, reused every month, so the address list is
  // not involved at all.
  if (found.bill.ln_address) {
    const fetched = await fetchInvoice(found.bill.ln_address, priced.sats, {
      fetchImpl: deps.fetchImpl,
    });
    return attachLightningInvoice(priced, fetched);
  }

  const allocation = await allocateAddress(db, {
    billId: found.bill.id,
    dedupeKey: result.dedupeKey,
  });
  return attachPaymentUri(priced, allocation, result);
}

/**
 * Book a deferred settlement for an advance notice.
 *
 * Only for routes declaring `email_kind: 'advance_notice'` — a biller that says
 * money WILL move on a date and sends nothing when it does. The notice itself
 * carries no payment request; a cron presents one the day after the stated
 * date (see src/settle/due.js).
 *
 * Idempotent on a composite notice key, so a re-delivered notice cannot book a
 * second check and therefore a second payment request for one charge.
 */
async function bookScheduledCheck(result, env, deps, routes, found = null) {
  if (result.outcome !== OUTCOMES.EXPECTATION) return null;
  const route = routes.find((r) => r.id === result.routeId);
  if (route?.email_kind !== 'advance_notice') return null;

  const scheduledDate = result.facts?.scheduled_date;
  const cents = result.facts?.total_charged_cents;
  if (!scheduledDate || !Number.isFinite(cents)) {
    return { ok: false, reason: 'notice_missing_date_or_amount' };
  }

  const db = deps.db ?? env.DB ?? null;
  // The bill was resolved once upstream. It is resolved AGAIN at fire time, so
  // a bill configured after the notice arrived still works.
  const recipients = result.source?.recipients || [];

  return scheduleCheck(db, {
    routeId: result.routeId,
    recipientEmail: found.ok ? found.bill.recipient_email : recipients[0] ?? null,
    billId: found.ok ? found.bill.id : null,
    cents,
    scheduledDate,
  });
}

/**
 * @param {object} message Cloudflare EmailMessage (or a test double)
 * @param {object} env Worker bindings
 * @param {{store?: {record: Function}, log?: Function, routes?: object[], db?: object,
 *          rate?: object, fetchImpl?: Function, events?: {append: Function}}} [deps]
 */
export async function handleIncomingEmail(message, env = {}, deps = {}) {
  const log = deps.log || (() => {});
  const routes = deps.routes || routesFor(env);
  const trustedAuthservIds = parseList(env.TRUSTED_AUTHSERV_IDS);

  let result;

  // The envelope is the one thing we always have, even when the bytes are
  // unreadable. Every outcome below carries it, so no delivered message can
  // produce a row with nothing identifying in it.
  const envelope = {
    envelopeFrom: message.from ?? null,
    envelopeTo: message.to ?? null,
    sizeBytes: typeof message.rawSize === 'number' ? message.rawSize : null,
  };

  if (typeof message.rawSize === 'number' && message.rawSize > MAX_RAW_BYTES) {
    result = {
      outcome: OUTCOMES.IGNORED,
      reason: 'raw_too_large',
      facts: null,
      dedupeKey: null,
      dkim: null,
      routeId: null,
      // headerFrom is deliberately null, not the envelope sender: we never read
      // the headers, so claiming a From we did not see would be a lie in the
      // audit log.
      source: { headerFrom: null, recipients: [], messageId: null, subject: null, ...envelope },
    };
  } else {
    try {
      const raw = await readRaw(message);
      result = classifyMessage({
        raw,
        envelopeFrom: message.from ?? null,
        // The routed address this arrived at. One of several recipient
        // candidates used to work out which bill the receipt belongs to.
        envelopeTo: message.to ?? null,
        routes,
        trustedAuthservIds,
      });
      result.source = { ...result.source, ...envelope };
    } catch (err) {
      // Classification is pure and catches its own parse failures, so reaching
      // here means a bug or an unreadable stream. Without this the whole
      // invocation would throw and the message would vanish from the record
      // entirely — the one thing this change exists to prevent.
      const detail = String((err && err.stack) || (err && err.message) || err);
      log('handler_threw', detail);
      result = {
        outcome: OUTCOMES.ERROR,
        reason: `handler_threw:${String((err && err.message) || err).slice(0, 120)}`,
        facts: null,
        dedupeKey: null,
        dkim: null,
        routeId: null,
        source: { headerFrom: null, recipients: [], messageId: null, subject: null, ...envelope },
      };
    }
  }

  if (deps.store?.record) {
    // The store is responsible for exactly-once semantics on result.dedupeKey.
    result.stored = await deps.store.record(result);
  }

  // Build the bitcoin payment request, if this receipt earns one. Never throws;
  // a failure anywhere in here produces a quote that states why, which the
  // notification then reports.
  // Which bill this belongs to, for every matched outcome — not only the ones
  // that settle. Recorded on the audit row and shown on the dashboard.
  result.billMatch = await resolveBill(result, env, deps);
  result.billId = result.billMatch?.ok ? result.billMatch.bill.id : null;

  result.quote = await buildPaymentRequest(result, env, deps, result.billMatch);

  // An advance notice cannot settle now, so book the follow-up instead.
  result.scheduledCheck = await bookScheduledCheck(result, env, deps, routes, result.billMatch);

  // A real payment request gets a settlement row, which is what the mark-paid
  // link in the notification points at and what the daily reminder reads.
  // Opened BEFORE notifying, because the notification needs its token.
  if (result.quote?.status === QUOTE_STATUS.OK) {
    // `now` is threaded through so the date stamped on the settlement is the
    // same one the cron compares against. Letting openSettlement read the wall
    // clock independently would make "already asked today" depend on two
    // clocks agreeing.
    const opened = await openSettlement(deps.db ?? env.DB ?? null, {
      settleKey: result.dedupeKey,
      source: 'receipt',
      routeId: result.routeId,
      billId: result.quote.billId,
      cents: result.quote.cents,
      sats: result.quote.sats,
      rateUsd: result.quote.rate?.usdPerBtc ?? null,
      rateSource: result.quote.rate?.source ?? null,
      rail: result.quote.rail,
      address: result.quote.address,
      addressPosition: result.quote.addressPosition,
      uri: result.quote.uri,
      confirmationId: result.facts?.confirmation_id ?? null,
      chargedOn: result.facts?.payment_date ?? null,
    }, { now: deps.now });
    result.settlement = opened.ok ? opened.settlement : null;
    result.settlementError = opened.ok ? null : opened.reason;
  }

  // Notify only for route-matched mail. Failures are recorded, never thrown:
  // a dead notifier must not cost us the decision we just made.
  result.notification = await sendNotification(result, env, {
    fetchImpl: deps.fetchImpl,
    quote: result.quote,
    scheduledCheck: result.scheduledCheck,
    settlement: result.settlement ?? null,
  });

  // Archive AFTER classification so a forwarding failure cannot swallow the
  // decision, and archive regardless of outcome so nothing silently vanishes.
  if (env.ARCHIVE_TO) {
    try {
      await message.forward(env.ARCHIVE_TO);
      result.archived = true;
    } catch (err) {
      result.archived = false;
      result.archiveError = String(err && err.message);
      log('archive_forward_failed', result.archiveError);
    }
  }

  // `from` and `subject` are logged for EVERY outcome, including `ignored`.
  // Without them an ignored message is indistinguishable from mail that never
  // arrived, which makes it impossible to tell broken routing from correct
  // rejection when smoke-testing a deployment.
  // Append-only audit log LAST, so the row captures the notification and archive
  // outcomes as well. Failures are recorded, never thrown.
  if (deps.events?.append) {
    result.event = await deps.events.append(result);
  }

  log('ingest', {
    outcome: result.outcome,
    reason: result.reason,
    routeId: result.routeId,
    dedupeKey: result.dedupeKey,
    cents: result.facts?.total_charged_cents ?? null,
    envelopeFrom: message.from ?? null,
    envelopeTo: message.to ?? null,
    from: result.source?.headerFrom ?? null,
    recipients: result.source?.recipients ?? null,
    messageId: result.source?.messageId ?? null,
    sizeBytes: result.source?.sizeBytes ?? null,
    subject: (result.source?.subject ?? '').slice(0, 120) || null,
    // Surfaced so a fresh deployment is self-configuring: send one real receipt,
    // read these two fields off `wrangler tail`, then set TRUSTED_AUTHSERV_IDS.
    observedAuthservId: result.dkim?.authservId ?? null,
    dkimPassedDomains: result.dkim?.passedDomains ?? null,
    notified: result.notification?.notified ?? false,
    notifyStatus: result.notification?.status ?? null,
    notifyError: result.notification?.error ?? null,
    quoteStatus: result.quote?.status ?? null,
    billId: result.billId,
    billError: result.billMatch && !result.billMatch.ok ? result.billMatch.reason : null,
    sats: result.quote?.sats ?? null,
    rate: result.quote?.rate?.usdPerBtc ?? null,
    addressPosition: result.quote?.addressPosition ?? null,
    addressesRemaining: result.quote?.remaining ?? null,
    settlementId: result.settlement?.id ?? null,
    settlementError: result.settlementError ?? null,
    checkScheduledFor: result.scheduledCheck?.dueOn ?? null,
    checkDuplicate: result.scheduledCheck?.duplicate ?? null,
    eventRecorded: result.event?.recorded ?? null,
  });

  // NOTE: we never message.setReject() an unrecognised sender. Rejecting the SMTP
  // transaction would bounce mail that may well be a genuine biller we have not
  // onboarded yet. Declining to create a trigger IS the rejection that matters.
  return result;
}
