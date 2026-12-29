import { describe, it, expect } from 'vitest';
import {
  moneyToCents,
  toIsoDate,
  maskRef,
  addressOf,
  domainOf,
  addressesOf,
  stripPlusTag,
  recipientCandidates,
} from '../src/parse/fields.js';

describe('moneyToCents', () => {
  it('parses the shapes real receipts use', () => {
    expect(moneyToCents('697.11')).toBe(69711);
    expect(moneyToCents('$358.12')).toBe(35812);
    expect(moneyToCents('0.00')).toBe(0);
    expect(moneyToCents('1,234.56')).toBe(123456);
    expect(moneyToCents(' $ 1,000.00 '.trim())).toBe(100000);
    expect(moneyToCents('250')).toBe(25000);
    expect(moneyToCents('5.5')).toBe(550);
  });

  it('refuses anything ambiguous rather than guessing', () => {
    // Trailing prose is the classic trap: "$358.12 (includes $1.50 service fee)".
    expect(moneyToCents('358.12 (includes $1.50 service fee)')).toBeNull();
    expect(moneyToCents('1-800-743-5000')).toBeNull();
    expect(moneyToCents('abc')).toBeNull();
    expect(moneyToCents('')).toBeNull();
    expect(moneyToCents(null)).toBeNull();
    expect(moneyToCents('12.345')).toBeNull();
    expect(moneyToCents('1,23.45')).toBeNull();
  });
});

describe('toIsoDate', () => {
  it('handles each biller’s format', () => {
    expect(toIsoDate('Oct 27, 2026')).toBe('2026-10-27');
    expect(toIsoDate('09/22/2026')).toBe('2026-09-22');
    expect(toIsoDate('12/1/2026')).toBe('2026-12-01');
    expect(toIsoDate('Nov 18, 2026')).toBe('2026-11-18');
    expect(toIsoDate('2026-03-04')).toBe('2026-03-04');
  });

  it('rejects impossible and unparseable dates', () => {
    expect(toIsoDate('Feb 30, 2026')).toBeNull();
    expect(toIsoDate('13/01/2026')).toBeNull();
    expect(toIsoDate('someday')).toBeNull();
    expect(toIsoDate('')).toBeNull();
    expect(toIsoDate('01/01/1999')).toBeNull();
  });
});

describe('maskRef', () => {
  it('passes already-masked values through and masks clear ones', () => {
    expect(maskRef('******1234-5')).toBe('******1234-5');
    expect(maskRef('654321')).toBe('…321');
    expect(maskRef('12')).toBe('…12');
    expect(maskRef(null)).toBeNull();
  });
});

describe('address helpers', () => {
  it('extracts addresses from From headers', () => {
    expect(addressOf('"Sunrun" <no-reply@email.sunrun.com>')).toBe('no-reply@email.sunrun.com');
    expect(addressOf('scmu@utilities.santacruzca.gov')).toBe('scmu@utilities.santacruzca.gov');
    expect(addressOf(null)).toBeNull();
    expect(domainOf('a@b.example')).toBe('b.example');
  });
});

describe('recipient extraction', () => {
  const headers = (pairs) => ({
    getAll: (name) => pairs.filter(([k]) => k.toLowerCase() === name).map(([, v]) => v),
  });

  it('collects every recipient header, envelope first', () => {
    const out = recipientCandidates(
      headers([
        ['Delivered-To', 'john.smith@gmail.com'],
        ['To', '"Smith, John" <john.smith@gmail.com>'],
        ['Cc', 'spouse@example.com, accountant@example.com'],
      ]),
      'bills@payforfriend.com',
    );
    expect(out[0]).toBe('bills@payforfriend.com');
    expect(out).toContain('john.smith@gmail.com');
    expect(out).toContain('spouse@example.com');
    expect(out).toContain('accountant@example.com');
  });

  it('offers the untagged form of a plus-tagged address', () => {
    // Forwarding setups routinely add a tag; the bill is configured without one.
    const out = recipientCandidates(headers([['To', 'john.smith+scmu@gmail.com']]));
    expect(out).toContain('john.smith+scmu@gmail.com');
    expect(out).toContain('john.smith@gmail.com');
  });

  it('does not emulate Gmail dot-insensitivity', () => {
    // Provider-specific, and treating two different-looking addresses as one is
    // how a bill gets misattributed.
    const out = recipientCandidates(headers([['To', 'john.smith@gmail.com']]));
    expect(out).not.toContain('johnsmith@gmail.com');
  });

  it('lowercases and de-duplicates', () => {
    const out = recipientCandidates(
      headers([['To', 'John.Smith@Gmail.com'], ['Delivered-To', 'john.smith@gmail.com']]),
    );
    expect(out.filter((a) => a === 'john.smith@gmail.com')).toHaveLength(1);
  });

  it('returns nothing when there is no recipient at all', () => {
    expect(recipientCandidates(headers([]))).toEqual([]);
  });
});
