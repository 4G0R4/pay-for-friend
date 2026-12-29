/**
 * Diagnostic test route. Matches ANY sender, so it exists only to exercise the
 * live pipeline end to end without waiting for a real bill.
 *
 * Two properties keep it honest:
 *  - It is never loaded unless ENABLE_TEST_ROUTE is set (see registry/routes.js).
 *  - It derives its confirmation id from the message's RFC 5322 Message-ID, so
 *    exactly-once dedupe keeps working rather than being switched off for tests.
 *    Re-sending the same message is correctly recognised as a replay.
 *
 * Recognised body: "Successfully charged you $99.99"
 */
import { moneyToCents } from '../fields.js';

export const id = 'test';

/** RFC 5322 date -> ISO day, via the UTC instant. */
function headerDateToIso(value) {
  if (!value) return null;
  const t = Date.parse(value);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString().slice(0, 10);
}

export function parse({ text, headers }) {
  const charged = /(?:successfully\s+)?charged\s+you\s+\$?([\d,]+(?:\.\d{2})?)/i.exec(text);
  const scheduled = /will\s+charge\s+you\s+\$?([\d,]+(?:\.\d{2})?)/i.exec(text);
  if (!charged && !scheduled) return { ok: false, reason: 'status_undetermined' };

  const status = charged ? 'completed' : 'scheduled';
  const total = moneyToCents((charged || scheduled)[1]);
  if (total == null) return { ok: false, reason: 'payment_amount_unparseable' };

  const date = headerDateToIso(headers?.get('date'));
  if (!date) return { ok: false, reason: 'payment_date_unparseable' };

  // Message-ID is globally unique per message, which is exactly what the
  // composite dedupe key needs. Strip the angle brackets.
  const messageId = (headers?.get('message-id') || '').trim().replace(/^<|>$/g, '');
  if (!messageId) return { ok: false, reason: 'missing_message_id' };

  return {
    ok: true,
    facts: {
      status,
      total_charged_cents: total,
      fee_cents: null,
      confirmation_id: messageId,
      payment_date: status === 'completed' ? date : null,
      scheduled_date: status === 'scheduled' ? date : null,
      due_date: null,
      account_ref: null,
    },
  };
}
