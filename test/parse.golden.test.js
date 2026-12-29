import { describe, it, expect } from 'vitest';
import { parseReceipt } from '../src/parse/index.js';
import { fixtureBytes, fixtureText, ENVELOPES } from './helpers.js';

describe('golden: real biller receipts', () => {
  it('SCMU — completed, settles on TOTAL CHARGED, e-check fee is zero', () => {
    const r = parseReceipt({ raw: fixtureBytes('scmu'), envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(true);
    expect(r.facts).toEqual({
      biller_id: 'scmu',
      status: 'completed',
      total_charged_cents: 69711,
      fee_cents: 0,
      confirmation_id: '200734285107',
      payment_date: '2026-10-27',
      scheduled_date: null,
      due_date: '2026-11-18',
      account_ref: '…321',
    });
    expect(r.match).toEqual({ routeId: 'scmu', envelopeMatch: true });
  });

  it('PG&E — completed despite an "Approved" subject, fee extracted from inside the amount', () => {
    const r = parseReceipt({ raw: fixtureBytes('pge'), envelopeFrom: ENVELOPES.pge });
    expect(r.ok).toBe(true);
    // The subject says "Autopay Approved"; the body says "has been processed".
    expect(r.source.subject).toMatch(/Approved/i);
    expect(r.facts.status).toBe('completed');
    expect(r.facts.total_charged_cents).toBe(35812);
    expect(r.facts.fee_cents).toBe(150);
    expect(r.facts.confirmation_id).toBe('101112');
    expect(r.facts.payment_date).toBe('2026-09-22');
    expect(r.facts.account_ref).toBe('******1234-5');
    expect(r.match.envelopeMatch).toBe(true);
  });

  it('Sunrun — SCHEDULED only, so it must never look like a completed payment', () => {
    const r = parseReceipt({ raw: fixtureBytes('sunrun'), envelopeFrom: ENVELOPES.sunrun });
    expect(r.ok).toBe(true);
    expect(r.facts.status).toBe('scheduled');
    expect(r.facts.total_charged_cents).toBe(25834);
    expect(r.facts.scheduled_date).toBe('2026-12-01');
    // The two properties that stop it driving a settlement:
    expect(r.facts.payment_date).toBeNull();
    expect(r.facts.confirmation_id).toBeNull();
    // Multipart: the text/plain alternative is preferred over the HTML one.
    expect(r.source.usedPart).toBe('text/plain');
  });

  it('Wodify — no payment-date field, so the Date header stands in for it', () => {
    const r = parseReceipt({ raw: fixtureBytes('wodify'), envelopeFrom: ENVELOPES.wodify });
    expect(r.ok).toBe(true);
    expect(r.facts).toEqual({
      biller_id: 'wodify',
      status: 'completed',
      total_charged_cents: 18900,
      fee_cents: null,
      confirmation_id: '00001914',
      // Nowhere in the body; taken from `Date: Thu, 26 Nov 2026 08:03:01 +0000`.
      payment_date: '2026-11-26',
      scheduled_date: null,
      due_date: '2026-11-26',
      account_ref: '…789',
    });
    expect(r.match).toEqual({ routeId: 'wodify', envelopeMatch: true });
  });

  it('Wodify — refuses when the prose amount and the invoice table disagree', () => {
    // The table says Final Charge $189.00; make the prose claim $1,890.00.
    const tampered = fixtureText('wodify').replace(
      'in the amount of $189.00',
      'in the amount of $1,890.00',
    );
    const r = parseReceipt({ raw: tampered, envelopeFrom: ENVELOPES.wodify });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('amount_disagrees_with_final_charge');
  });

  it('Wodify — ordinary gym mail from the same sender stays silent', () => {
    // The sender is Wodify's generic outbound address, shared by every gym on
    // the platform, so non-invoice traffic is expected and must not shout.
    const notAnInvoice = fixtureText('wodify')
      .replace(/Invoice #/g, 'Class on')
      .replace(/invoice #/gi, 'class on');
    const r = parseReceipt({ raw: notAnInvoice, envelopeFrom: ENVELOPES.wodify });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_a_wodify_invoice');
    expect(r.ignore).toBe(true);
  });

  it('Wodify — an invoice that does not say it was paid is LOUD, not ignored', () => {
    const unpaid = fixtureText('wodify').replace(/payment has been made/gi, 'payment is due');
    const r = parseReceipt({ raw: unpaid, envelopeFrom: ENVELOPES.wodify });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('status_undetermined');
    expect(r.ignore).toBe(false);
  });

  it('never returns a total above the sanity ceiling for any fixture', () => {
    for (const name of ['scmu', 'pge', 'sunrun', 'wodify']) {
      const r = parseReceipt({ raw: fixtureBytes(name), envelopeFrom: ENVELOPES[name] });
      expect(r.ok).toBe(true);
      expect(r.facts.total_charged_cents).toBeGreaterThan(0);
      expect(r.facts.total_charged_cents).toBeLessThan(10_000_000);
    }
  });
});

describe('Sunrun: the scheduled date drives deferred settlement', () => {
  // This date is not cosmetic: store/checks.js schedules the payment request
  // for the day AFTER it. Misreading 12/1/2026 as 1 December vs 12 January
  // would ask for bitcoin either a month early or a month late.
  const body = (line) =>
    [
      'Delivered-To: john.smith@gmail.com',
      'Authentication-Results: mx.google.com; dkim=pass header.i=@email.sunrun.com',
      'From: "Sunrun" <no-reply@email.sunrun.com>',
      'To: <john.smith@gmail.com>',
      'Subject: Your Sunrun automatic payment is scheduled',
      'Date: Wed, 25 Nov 2026 14:02:16 -0600',
      'Content-Type: text/plain; charset=utf-8',
      '',
      line,
      '',
    ].join('\r\n');

  it('reads 12/1/2026 as 1 December, US month-first', () => {
    const r = parseReceipt({
      raw: fixtureBytes('sunrun'),
      envelopeFrom: ENVELOPES.sunrun,
    });
    expect(r.facts.scheduled_date).toBe('2026-12-01');
  });

  it('handles single- and double-digit month and day alike', () => {
    const cases = [
      ['Your automatic ACH payment of $258.34 is scheduled for 12/1/2026.', '2026-12-01'],
      ['Your automatic ACH payment of $258.34 is scheduled for 12/01/2026.', '2026-12-01'],
      ['Your automatic ACH payment of $258.34 is scheduled for 1/5/2027.', '2027-01-05'],
      ['Your automatic ACH payment of $1,258.34 is scheduled for 7/31/2027.', '2027-07-31'],
    ];
    for (const [line, expected] of cases) {
      const r = parseReceipt({ raw: body(line), envelopeFrom: ENVELOPES.sunrun });
      expect(r.ok, line).toBe(true);
      expect(r.facts.scheduled_date, line).toBe(expected);
      expect(r.facts.status).toBe('scheduled');
    }
  });

  it('refuses rather than guessing when the date is missing', () => {
    const r = parseReceipt({
      raw: body('Your automatic ACH payment of $258.34 is scheduled for soon.'),
      envelopeFrom: ENVELOPES.sunrun,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('status_undetermined');
  });
});

describe('SCMU: not every message from this sender is a receipt', () => {
  // A real false positive. The autopay-schedule confirmation shares the sender,
  // the subject ("Payment Email for Santa Cruz Municipal Utilities"), the table
  // layout, the Confirmation number and the Processing fee. It differs in two
  // places, and the parser has to key on them.
  it('refuses the autopay-schedule confirmation, and says to ignore it', () => {
    const r = parseReceipt({ raw: fixtureBytes('scmu-false'), envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('autopay_schedule_not_a_payment');
    // `ignore` is what keeps it silent rather than "needs attention".
    expect(r.ignore).toBe(true);
    // The sender still matched, so the row says which biller it came from.
    expect(r.route).toBe('scmu');
  });

  it('still parses the real receipt', () => {
    const r = parseReceipt({ raw: fixtureBytes('scmu'), envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(true);
    expect(r.facts.total_charged_cents).toBe(69711);
  });

  it('keeps "needs attention" for mail that is neither', () => {
    // A template change must stay loud. Only KNOWN non-receipts are ignored;
    // anything unrecognised still asks for a human.
    const body = fixtureText('scmu')
      .replace(/pleased to confirm your payment with/gi, 'something else entirely')
      .replace(/summary of your payment transaction/gi, 'summary of the thing')
      .replace(/your payment has been received/gi, 'the thing happened');
    const r = parseReceipt({ raw: body, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('status_undetermined');
    expect(r.ignore).toBe(false);
  });

  it('does not mistake "Amount to be charged" for "Total amount charged"', () => {
    // The autopay mail carries `Amount to be charged: Bill Amount`. Reading that
    // as the total would produce a payment request for an unparseable sum.
    const r = parseReceipt({ raw: fixtureBytes('scmu-false'), envelopeFrom: ENVELOPES.scmu });
    expect(r.facts).toBeUndefined();
  });
});
