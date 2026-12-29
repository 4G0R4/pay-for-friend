/**
 * settle/reminders — the daily "you have not marked this paid" nudge.
 *
 * Both kinds of settlement end up here. A confirmation receipt settles on
 * arrival and a scheduled charge settles the morning after its date, but once
 * the request exists neither has any way of knowing it was honoured, so both
 * are asked about again every day until the btc_payer opens the mark-paid link.
 *
 * ## Why the original request is re-sent unchanged
 *
 * Same destination, same sats. A reminder is a reminder of a request already
 * made, not a fresh quote: re-pricing every morning would change what is owed
 * daily and leave no agreed figure to settle on. The reminder states the
 * quote's age instead, so a stale one is visible.
 *
 * Lightning is the one exception, and only in form: a BOLT11 invoice EXPIRES,
 * so re-sending the stored one would hand over something unpayable. A fresh
 * invoice is fetched for the SAME frozen `sats`. The figure never moves; only
 * the invoice encoding it does.
 *
 * ## Why there is a cap
 *
 * A charge that never cleared would otherwise notify every day for ever. After
 * MAX_PAYMENT_REMINDERS the row becomes `expired` and goes quiet, staying
 * visible on the dashboard. The btc_payer can also end it deliberately with
 * "Stop reminding me", which is the honest answer when a charge failed.
 *
 * ## `force`
 *
 * An operator pressing "Run now" wants to see the notification, now. A forced
 * run therefore ignores "already notified today" and the cap — and in exchange
 * leaves both untouched: it does not advance the counter and does not move
 * `last_notified_on`, so pressing the button cannot expire a settlement or
 * cancel tomorrow's scheduled reminder.
 *
 * It re-sends from the SETTLEMENT, never from a fresh quote. The settlement is
 * the record of what was asked for; re-pricing on a resend would put an amount
 * on the phone that does not match the amount on file.
 */
import {
  remindersDue,
  unpaidSettlements,
  recordReminder,
  updateInvoice,
  maxReminders,
} from '../store/settlements.js';
import { fetchInvoice } from './lnurl.js';
import { sendReminderNotification } from '../notify/ntfy.js';
import { routeById, routesFor } from '../registry/routes.js';

/**
 * @param {object} env Worker bindings
 * @param {{db?: object, now?: () => Date, fetchImpl?: Function, log?: Function,
 *          limit?: number, force?: boolean}} [deps]
 */
export async function runReminders(env = {}, deps = {}) {
  const log = deps.log || (() => {});
  const db = deps.db ?? env.DB ?? null;
  const now = deps.now ? deps.now() : new Date();
  const today = now.toISOString().slice(0, 10);
  const cap = maxReminders(env);

  const force = Boolean(deps.force);
  const limit = deps.limit ?? 25;
  const due = force
    ? await unpaidSettlements(db, { limit })
    : await remindersDue(db, today, { limit, cap });
  if (!due.ok) {
    log('reminders_unavailable', { reason: due.reason });
    return { ok: false, reason: due.reason, forced: force, sent: 0, skipped: 0, failed: 0, results: [] };
  }
  if (!due.rows.length) {
    return { ok: true, today, forced: force, sent: 0, skipped: 0, failed: 0, results: [] };
  }

  const routes = routesFor(env);
  const results = [];

  for (const settlement of due.rows) {
    const route = routeById(settlement.route_id, routes);

    // Lightning: the stored invoice has very likely expired, so get a new one
    // for the same amount. A failure here means no reminder at all rather than
    // a reminder carrying a dead invoice — the row stays unpaid and tomorrow
    // retries.
    let current = settlement;
    let invoiceError = null;
    if (settlement.rail === 'lightning') {
      const fetched = await fetchInvoice(settlement.address, settlement.sats, {
        fetchImpl: deps.fetchImpl,
      });
      if (fetched.ok) {
        const uri = `lightning:${fetched.invoice}`;
        await updateInvoice(db, settlement.id, uri);
        current = { ...settlement, uri };
      } else {
        invoiceError = fetched.reason;
      }
    }

    const notification = invoiceError
      ? { notified: false, error: `invoice:${invoiceError}` }
      : await sendReminderNotification(
          { settlement: current, route, env, today },
          { fetchImpl: deps.fetchImpl },
        );
    const delivered = Boolean(notification.notified);
    // `skipped` means notifications are switched OFF by configuration (empty
    // NTFY_URL), not that anything broke. Retrying that daily would achieve
    // nothing, so it counts as done — unlike a genuine send failure, which
    // leaves the counter alone so tomorrow retries.
    const skipped = Boolean(notification.skipped);
    const recorded = force
      ? { status: settlement.status, reminders: settlement.reminders }
      : await recordReminder(db, settlement.id, { notified: delivered || skipped, today, cap });

    const summary = {
      id: settlement.id,
      settleKey: settlement.settle_key,
      routeId: settlement.route_id,
      sats: settlement.sats,
      rail: settlement.rail ?? 'onchain',
      reminders: recorded.reminders ?? settlement.reminders,
      status: recorded.status ?? settlement.status,
      notified: delivered,
      skipped,
      error: delivered || skipped ? null : notification.error ?? 'not_delivered',
    };
    results.push({ ...summary, settlement: current, route });
    log('payment_reminder', summary);
  }

  return {
    ok: true,
    today,
    forced: force,
    sent: results.filter((r) => r.notified).length,
    skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => !r.notified && !r.skipped).length,
    results,
  };
}
