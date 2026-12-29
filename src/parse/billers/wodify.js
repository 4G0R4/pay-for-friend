/**
 * Wodify — gym-management platform, mailing through Amazon SES.
 *
 * This biller differs from the utilities in three ways that shape the parser.
 *
 *  1. THE SENDER IS SHARED. `info@wodifymail.com` is Wodify's generic outbound
 *     address for every gym on the platform, not a billing-only address like
 *     `scmu@utilities.santacruzca.gov`. The gym is identified only by Reply-To
 *     and by prose in the body. So this route sees ordinary gym mail —
 *     announcements, class notices — and must stay quiet on it rather than
 *     shouting `status_undetermined` at every newsletter. See IS_INVOICE below.
 *
 *     The corollary: a member of TWO Wodify gyms would see both gyms' invoices
 *     on one route and one recipient address, and they would collapse into one
 *     bill. Nothing here detects that. If it ever happens, the fix is a
 *     per-gym route pinned on Reply-To.
 *
 *  2. THERE IS NO PAYMENT-DATE FIELD. The invoice carries a Due Date, a
 *     Membership Date range and an Invoice #, but never the date the money
 *     moved. The honest substitute is the message's own Date header: this is
 *     transactional mail (`X-Wodify-Email-Type: transactional`) sent at the
 *     moment of the charge, so it is accurate to the second. Due Date is NOT
 *     used for this — it is the date the charge was owed, which diverges from
 *     the date it was taken the moment a payment is late or retried.
 *
 *  3. THE AMOUNT APPEARS TWICE. Once in the invoice table as `Final Charge`,
 *     once in the prose as "in the amount of $189.00". Both are read and they
 *     must agree, or the parse is refused. A template whose prose and table
 *     drift apart is exactly the case where guessing sends the wrong amount of
 *     bitcoin.
 */
import { moneyToCents, toIsoDate, labelledValue, maskRef } from '../fields.js';

export const id = 'wodify';

/**
 * The invoice skeleton. Present on a Wodify invoice and on nothing else the
 * platform sends. Mail that fails this is ordinary gym traffic, reported as
 * ignorable so it stays silent.
 */
const IS_INVOICE = /invoice\s*#/i;

/** The prose sentence, which carries the amount. The authoritative "paid" signal. */
const PAID = /payment has been made through wodify(?:\s+by\s+.{0,80}?)?\s+in the amount of\s+\$?([\d,]+\.\d{2})/i;

/** RFC 5322 date -> ISO day, via the UTC instant. */
function headerDateToIso(value) {
  if (!value) return null;
  const t = Date.parse(value);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * Read the money on the line after a bare label. The invoice table puts every
 * label in its own cell with the figure in the next, and the labels carry no
 * colon, so `labelledValue` cannot see them.
 */
function tableAmount(lines, label) {
  const want = label.toLowerCase();
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim().toLowerCase() !== want) continue;
    for (let j = i + 1; j < lines.length && j <= i + 2; j += 1) {
      const cents = moneyToCents(lines[j]);
      if (cents != null) return cents;
    }
  }
  return null;
}

export function parse({ lines, text, headers }) {
  // Checked FIRST. Not an invoice at all -> not our business, and silent.
  if (!IS_INVOICE.test(text)) {
    return { ok: false, reason: 'not_a_wodify_invoice', ignore: true };
  }

  const paid = PAID.exec(text);
  if (!paid) {
    // Deliberately NOT ignored. This IS an invoice from the pinned sender, and
    // it does not say the payment was made — either an unpaid invoice, which a
    // human needs to see, or a template change, which must not silently
    // swallow real payments.
    return { ok: false, reason: 'status_undetermined' };
  }

  const total = moneyToCents(paid[1]);
  if (total == null) return { ok: false, reason: 'payment_amount_unparseable' };

  // Cross-check against the invoice table. Absent is tolerated (the prose alone
  // is a complete statement of the amount); present and different is not.
  const finalCharge = tableAmount(lines, 'Final Charge');
  if (finalCharge != null && finalCharge !== total) {
    return { ok: false, reason: 'amount_disagrees_with_final_charge' };
  }

  const date = headerDateToIso(headers?.get('date'));
  if (!date) return { ok: false, reason: 'payment_date_unparseable' };

  // Unique per invoice, which is what the composite dedupe key needs.
  const invoiceNo = labelledValue(lines, 'Invoice #');
  if (!invoiceNo) return { ok: false, reason: 'invoice_number_missing' };

  const acct = (/using\s+(?:[A-Za-z ]+?)\s*-\s*(\d{3,4})\b/i.exec(text) || [])[1];

  return {
    ok: true,
    facts: {
      status: 'completed',
      total_charged_cents: total,
      // Wodify shows Subtotal / Tax / Final Charge. Tax is not a processing
      // fee, and no processing-fee line exists, so there is nothing to report.
      fee_cents: null,
      confirmation_id: invoiceNo,
      payment_date: date,
      scheduled_date: null,
      due_date: toIsoDate(labelledValue(lines, 'Due Date')),
      account_ref: maskRef(acct),
    },
  };
}
