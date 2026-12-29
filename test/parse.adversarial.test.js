import { describe, it, expect } from 'vitest';
import { parseReceipt } from '../src/parse/index.js';
import { fixtureText, fixtureBytes, ENVELOPES } from './helpers.js';

/** Every case here must FAIL CLOSED: ok === false, and never a guessed amount. */
describe('adversarial: parse must fail closed', () => {
  it('refuses an unknown sender outright', () => {
    const raw = fixtureText('scmu').replace(
      'From: scmu@utilities.santacruzca.gov',
      'From: attacker@evil.example',
    );
    const r = parseReceipt({ raw, envelopeFrom: 'attacker@evil.example' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no_matching_route');
  });

  it('refuses a lookalike sender domain', () => {
    const raw = fixtureText('scmu').replace(
      'From: scmu@utilities.santacruzca.gov',
      'From: scmu@utilities-santacruzca.gov',
    );
    const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no_matching_route');
  });

  it('refuses when the total-charged field is missing', () => {
    const raw = fixtureText('scmu').replace(/Total amount charged/g, 'Total amount chrgd');
    const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('total_amount_charged_unparseable');
    expect(r.facts).toBeUndefined();
  });

  it('refuses a total it cannot parse unambiguously, instead of taking a prefix', () => {
    // NB: ">697.11<" occurs twice (Payment amount AND Total amount charged), so
    // a plain string replace would only hit the first and leave the total valid.
    const raw = fixtureText('scmu').replace(/>697\.11</g, '>697.11 or so<');
    const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('total_amount_charged_unparseable');
  });

  it('refuses when no status language is present', () => {
    // All THREE receipt phrases have to go. Any one of them is accepted, so a
    // template that drops one still parses — the autopay-schedule confirmation
    // carries none of them, which is what tells the two apart.
    const raw = fixtureText('scmu')
      .replace(/your payment has been received/gi, 'nothing to report here')
      .replace(/pleased to confirm your payment with/gi, 'hello there')
      .replace(/summary of your payment transaction/gi, 'summary of something');
    const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('status_undetermined');
  });

  it('still parses a receipt that keeps only one of the three phrases', () => {
    for (const keep of [
      /your payment has been received/i,
      /pleased to confirm your payment with/i,
      /summary of your payment transaction/i,
    ]) {
      let raw = fixtureText('scmu');
      for (const drop of [
        /your payment has been received/gi,
        /pleased to confirm your payment with/gi,
        /summary of your payment transaction/gi,
      ]) {
        if (!keep.test(drop.source.replace(/\\/g, ''))) raw = raw.replace(drop, 'redacted');
      }
      const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
      expect(r.ok, keep.source).toBe(true);
    }
  });

  it('refuses a truncated message with no body', () => {
    const raw = fixtureText('scmu').split(/\r?\n\r?\n/)[0];
    const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(['empty_body', 'status_undetermined']).toContain(r.reason);
  });

  it('refuses a total above the sanity ceiling', () => {
    const raw = fixtureText('scmu').replace(/697\.11/g, '250000.00');
    const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('total_exceeds_sanity_ceiling');
  });

  it('refuses a fee larger than the total', () => {
    const raw = fixtureText('scmu').replace('>0.00<', '>900.00<');
    const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('fee_exceeds_total');
  });
});

describe('adversarial: field selection', () => {
  it('does not mistake the masked BANK account for the utility account', () => {
    const r = parseReceipt({ raw: fixtureBytes('scmu'), envelopeFrom: ENVELOPES.scmu });
    // Two "Account number:" labels exist; the masked bank one must not win.
    expect(r.facts.account_ref).toBe('…321');
    expect(r.facts.account_ref).not.toContain('*');
  });

  it('does not mistake a phone number in the footer for money', () => {
    const r = parseReceipt({ raw: fixtureBytes('pge'), envelopeFrom: ENVELOPES.pge });
    // PG&E's footer carries 1-800-743-5000.
    expect(r.facts.total_charged_cents).toBe(35812);
  });

  it('prefers "Total amount charged" over "Payment amount" when they differ', () => {
    // Simulate a card payment: a 3% fee makes the two figures diverge, and the
    // proxy is out the TOTAL, not the bill amount.
    // String.replace hits only the FIRST match, which is the Payment amount
    // cell; the second ">697.11<" is the total and is deliberately left alone.
    const raw = fixtureText('scmu')
      .replace('>697.11<', '>676.20<')
      .replace('>0.00<', '>20.91<');
    const r = parseReceipt({ raw, envelopeFrom: ENVELOPES.scmu });
    expect(r.ok).toBe(true);
    expect(r.facts.fee_cents).toBe(2091);
    // 676.20 + 20.91 = 697.11. Reading "Payment amount" here would short the
    // proxy by the fee every single month.
    expect(r.facts.total_charged_cents).toBe(69711);
  });
});
