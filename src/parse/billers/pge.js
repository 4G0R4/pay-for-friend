/**
 * PG&E — KUBRA-operated bill pay (Return-Path kubra.billpay.pge.com, SendGrid).
 *
 * Two traps live in this template:
 *  1. The SUBJECT says "Autopay Approved" while the body says the payment "has
 *     been processed". The body is authoritative; trusting the subject would
 *     misclassify a completed payment as merely scheduled.
 *  2. The fee is embedded in the amount string — "$358.12 (includes $1.50
 *     service fee)" — so the quoted figure is already the total charged.
 */
import { labelledValue, moneyToCents, toIsoDate, maskRef } from '../fields.js';

export const id = 'pge';

export function parse({ lines, text }) {
  const completed = /ha[sv]e? been processed|payment has been (received|posted)/i.test(text);
  const scheduled = /is scheduled (for|to)|will be (processed|withdrawn)/i.test(text);
  if (!completed && !scheduled) return { ok: false, reason: 'status_undetermined' };
  const status = completed ? 'completed' : 'scheduled';

  const total = moneyToCents(
    (/Payment Amount:\s*\$?([\d,]+\.\d{2})/i.exec(text) || [])[1] ??
      labelledValue(lines, 'Payment Amount'),
  );
  if (total == null) return { ok: false, reason: 'payment_amount_unparseable' };

  const date = toIsoDate(
    (/Date of Payment:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i.exec(text) || [])[1] ??
      labelledValue(lines, 'Date of Payment'),
  );
  if (!date) return { ok: false, reason: 'payment_date_unparseable' };

  const fee = moneyToCents((/includes\s*\$?([\d,]+\.\d{2})\s*service fee/i.exec(text) || [])[1]);
  const acct = (/account\s+([*x]{2,}[\d-]+)/i.exec(text) || [])[1];

  return {
    ok: true,
    facts: {
      status,
      total_charged_cents: total,
      fee_cents: fee,
      confirmation_id: labelledValue(lines, 'Confirmation Number'),
      payment_date: status === 'completed' ? date : null,
      scheduled_date: status === 'scheduled' ? date : null,
      due_date: null,
      account_ref: maskRef(acct),
    },
  };
}
