/**
 * Sunrun — Salesforce Marketing Cloud template.
 *
 * This biller is the reason `status` exists. Its mail is an ADVANCE notice
 * ("is scheduled for 12/1/2026") with NO confirmation number, so it can never
 * drive a settlement: paying on it would send bitcoin before the ACH clears,
 * and ACH can still fail. It records an expectation and nothing more.
 */
import { moneyToCents, toIsoDate } from '../fields.js';

export const id = 'sunrun';

export function parse({ text }) {
  const scheduledHit = /payment of \$?([\d,]+\.\d{2})\s+is scheduled for\s+(\d{1,2}\/\d{1,2}\/\d{4})/i.exec(text);
  const completedHit = /payment of \$?([\d,]+\.\d{2})\s+(?:was|has been)\s+(?:processed|received|applied)/i.exec(text);

  if (!scheduledHit && !completedHit) return { ok: false, reason: 'status_undetermined' };
  const status = completedHit ? 'completed' : 'scheduled';

  const total = moneyToCents((completedHit || scheduledHit)[1]);
  if (total == null) return { ok: false, reason: 'payment_amount_unparseable' };

  const date = scheduledHit
    ? toIsoDate(scheduledHit[2])
    : toIsoDate((/on\s+(\d{1,2}\/\d{1,2}\/\d{4})/i.exec(text) || [])[1]);
  if (!date) return { ok: false, reason: 'payment_date_unparseable' };

  return {
    ok: true,
    facts: {
      status,
      total_charged_cents: total,
      fee_cents: null,
      confirmation_id: null,
      payment_date: status === 'completed' ? date : null,
      scheduled_date: status === 'scheduled' ? date : null,
      due_date: null,
      account_ref: null,
    },
  };
}
