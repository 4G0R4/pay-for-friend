/**
 * City of Santa Cruz Municipal Utilities — SpryPoint SpryEngage receipt.
 * Table layout: every label sits in its own cell with the value in the next.
 *
 * Not every message from this sender is a receipt: the autopay-schedule
 * confirmation shares the subject, the layout and most of the fields. See
 * NOT_A_PAYMENT below.
 *
 * Note the two distinct `Account number:` labels — the utility account, then the
 * masked bank account under "Payment Method Information". We take the first
 * UNMASKED one, so the order of those sections cannot silently poison the field.
 */
import { labelledValue, moneyToCents, toIsoDate, maskRef, isMasked } from '../fields.js';

export const id = 'scmu';

/**
 * The phrases that mark a completed PAYMENT receipt. Any one is enough, so a
 * template that drops one still parses.
 */
const PAYMENT = /pleased to confirm your payment with|summary of your payment transaction|your payment has been received/i;

/**
 * SCMU mail that is recognisably NOT a payment. The autopay-schedule
 * confirmation is near-identical in layout — same sender, same subject, same
 * "Confirmation number" and "Processing fee" fields — and differs only in
 * saying "AutoPay schedule … has been updated" where a receipt says "payment",
 * and in labelling the amount "Amount to be charged: Bill Amount" instead of
 * "Total amount charged: 697.11".
 */
const NOT_A_PAYMENT = /confirm your autopay schedule|summary of your schedule|autopay schedule .{0,40}has been updated/i;

export function parse({ lines, text }) {
  // Checked FIRST, and reported as something to ignore rather than something to
  // look at. This is ordinary mail from a pinned biller that simply is not a
  // receipt; treating it as unparseable sent a "needs attention" notification
  // every time the autopay schedule changed.
  if (NOT_A_PAYMENT.test(text) && !PAYMENT.test(text)) {
    return { ok: false, reason: 'autopay_schedule_not_a_payment', ignore: true };
  }

  const completed = PAYMENT.test(text);
  const scheduled = /is scheduled (for|to)/i.test(text);
  if (!completed && !scheduled) {
    // Deliberately NOT ignored: this is mail from a pinned biller that matches
    // neither a receipt nor a known non-receipt. Surfacing it loudly is the
    // only thing that catches a template change before it silently swallows a
    // real payment.
    return { ok: false, reason: 'status_undetermined' };
  }
  const status = completed ? 'completed' : 'scheduled';

  // Settle on the TOTAL CHARGED, never "Payment amount": the total includes the
  // processing fee, and the fee is what left the proxy's pocket.
  const totalRaw = labelledValue(lines, 'Total amount charged');
  const total = moneyToCents(totalRaw);
  if (total == null) return { ok: false, reason: 'total_amount_charged_unparseable' };

  const date = toIsoDate(labelledValue(lines, 'Payment date'));
  if (!date) return { ok: false, reason: 'payment_date_unparseable' };

  const fee = moneyToCents(labelledValue(lines, 'Processing fee'));
  const acct = labelledValue(lines, 'Account number', { accept: (v) => !isMasked(v) });

  return {
    ok: true,
    facts: {
      status,
      total_charged_cents: total,
      fee_cents: fee,
      confirmation_id: labelledValue(lines, 'Confirmation number'),
      payment_date: status === 'completed' ? date : null,
      scheduled_date: status === 'scheduled' ? date : null,
      due_date: toIsoDate(labelledValue(lines, 'Date due')),
      account_ref: maskRef(acct),
    },
  };
}
