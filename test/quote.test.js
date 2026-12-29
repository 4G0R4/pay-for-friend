import { describe, it, expect } from 'vitest';
import {
  quoteAmount,
  attachPaymentUri,
  satsFor,
  resolvePolicy,
  QUOTE_STATUS,
  DEFAULT_MAX_SATS,
} from '../src/settle/quote.js';
import { OUTCOMES } from '../src/ingest/classify.js';

const BILL = {
  id: 'scmu-john',
  route_id: 'scmu',
  recipient_email: 'john.smith@gmail.com',
  proxy_payer: 'Alice',
  btc_payer: 'John',
  spread_bps: null,
  spread_favours: null,
};

const RATE = { ok: true, usdPerBtc: 90000, source: 'coinbase', asOf: '2026-11-29T20:14:02.000Z' };

function trigger(cents = 69711, extra = {}) {
  return {
    outcome: OUTCOMES.TRIGGER,
    routeId: 'scmu',
    dedupeKey: 'scmu:200734285107:2026-10-27:69711',
    facts: {
      biller_id: 'scmu',
      status: 'completed',
      total_charged_cents: cents,
      payment_date: '2026-10-27',
      confirmation_id: '200734285107',
      ...extra,
    },
  };
}

describe('resolvePolicy', () => {
  it('defaults to 2% in btc_payer\'s favour', () => {
    expect(resolvePolicy({})).toMatchObject({ spreadBps: 200, spreadFavours: 'btc_payer' });
  });

  it('lets a bill row override the env', () => {
    const policy = resolvePolicy(
      { SPREAD_BPS: '200', SPREAD_FAVOURS: 'btc_payer' },
      { spread_bps: 50, spread_favours: 'proxy_payer' },
    );
    expect(policy).toMatchObject({ spreadBps: 50, spreadFavours: 'proxy_payer' });
  });

  it('treats any unrecognised direction as btc_payer rather than guessing', () => {
    expect(resolvePolicy({ SPREAD_FAVOURS: 'whoever' }).spreadFavours).toBe('btc_payer');
  });
});

describe('satsFor', () => {
  const base = { spreadBps: 0, spreadFavours: 'btc_payer' };

  it('converts cents to sats at the given rate', () => {
    // $697.11 at $90,000/BTC = 0.00774566... BTC
    expect(satsFor(69711, 90000, base)).toBe(774566);
  });

  it('moves the amount in the direction the spread names', () => {
    const none = satsFor(69711, 90000, base);
    const btc = satsFor(69711, 90000, { spreadBps: 200, spreadFavours: 'btc_payer' });
    const proxy = satsFor(69711, 90000, { spreadBps: 200, spreadFavours: 'proxy_payer' });
    // btc_payer's favour means btc_payer parts with LESS bitcoin.
    expect(btc).toBeLessThan(none);
    expect(proxy).toBeGreaterThan(none);
    expect(btc).toBe(759075);
    expect(proxy).toBe(790058);
  });

  it('rounds in favour of whoever the spread favours', () => {
    // The fraction of a sat must never silently reverse the spread direction.
    const favouringBtc = satsFor(1, 90000, { spreadBps: 1, spreadFavours: 'btc_payer' });
    const favouringProxy = satsFor(1, 90000, { spreadBps: 1, spreadFavours: 'proxy_payer' });
    expect(favouringBtc).toBeLessThanOrEqual(favouringProxy);
  });

  it('refuses a nonsense rate or amount instead of returning a number', () => {
    expect(satsFor(69711, 0, base)).toBeNull();
    expect(satsFor(69711, -1, base)).toBeNull();
    expect(satsFor(69711, NaN, base)).toBeNull();
    expect(satsFor(0, 90000, base)).toBeNull();
    expect(satsFor(-100, 90000, base)).toBeNull();
  });
});

describe('quoteAmount: refusals', () => {
  it('never quotes anything but a trigger', () => {
    for (const outcome of [OUTCOMES.HELD, OUTCOMES.EXPECTATION, OUTCOMES.IGNORED, OUTCOMES.NEEDS_ATTENTION]) {
      const q = quoteAmount({ ...trigger(), outcome }, {}, { bill: BILL, rate: RATE });
      expect(q.status).toBe(QUOTE_STATUS.NOT_A_TRIGGER);
      expect(q.sats).toBeNull();
    }
  });

  it('reports which lookup failed, so the notification can name the fix', () => {
    const cases = [
      ['no_bill_for_recipient', QUOTE_STATUS.NO_BILL],
      ['ambiguous_bill_for_recipient', QUOTE_STATUS.AMBIGUOUS_BILL],
      ['no_recipient_on_message', QUOTE_STATUS.NO_RECIPIENT],
      ['no_d1_binding', QUOTE_STATUS.NO_DB],
    ];
    for (const [billError, status] of cases) {
      expect(quoteAmount(trigger(), {}, { bill: null, billError, rate: RATE }).status).toBe(status);
    }
  });

  it('refuses when the rate is unavailable, and says so', () => {
    const q = quoteAmount(trigger(), {}, { bill: BILL, rate: { ok: false, error: 'http_503' } });
    expect(q.status).toBe(QUOTE_STATUS.NO_RATE);
    expect(q.rateError).toBe('http_503');
    expect(q.sats).toBeNull();
  });

  it('caps the request, so a rate off by orders of magnitude cannot ask for a fortune', () => {
    // A rate 1000x too low turns a $697 bill into ~0.77 BTC.
    const q = quoteAmount(trigger(), {}, { bill: BILL, rate: { ...RATE, usdPerBtc: 90 } });
    expect(q.status).toBe(QUOTE_STATUS.OVER_MAX);
    expect(q.sats).toBeGreaterThan(DEFAULT_MAX_SATS);
    // The figure is still reported, so the notification can show what it would
    // have asked for.
    expect(q.satsDisplay).toBeTruthy();
  });

  it('refuses a dust amount', () => {
    const q = quoteAmount(trigger(1), {}, { bill: BILL, rate: RATE });
    expect(q.status).toBe(QUOTE_STATUS.BELOW_MIN);
  });

  it('honours env overrides for the bounds', () => {
    const env = { MIN_SETTLEMENT_SATS: '0', MAX_SETTLEMENT_SATS: '1' };
    expect(quoteAmount(trigger(), env, { bill: BILL, rate: RATE }).status).toBe(QUOTE_STATUS.OVER_MAX);
  });
});

describe('quoteAmount: success', () => {
  it('prices the receipt without consuming an address', () => {
    const q = quoteAmount(trigger(), {}, { bill: BILL, rate: RATE });
    expect(q.status).toBe(QUOTE_STATUS.OK);
    expect(q.sats).toBe(759075);
    expect(q.btc).toBe('0.00759075');
    expect(q.billId).toBe('scmu-john');
    expect(q.rate).toEqual({ usdPerBtc: 90000, source: 'coinbase', asOf: RATE.asOf });
    // No address and no URI yet: that is step two, and it is the step that
    // spends a consumable.
    expect(q.address).toBeNull();
    expect(q.uri).toBeNull();
  });

  it('settles on the total charged, which includes the fee', () => {
    // PG&E embeds a $1.50 fee inside the amount; settling on the bill rather
    // than the total would short the proxy by the fee every month.
    const withFee = quoteAmount(trigger(35812, { fee_cents: 150 }), {}, { bill: BILL, rate: RATE });
    const withoutFee = quoteAmount(trigger(35662), {}, { bill: BILL, rate: RATE });
    expect(withFee.sats).toBeGreaterThan(withoutFee.sats);
  });
});

describe('attachPaymentUri', () => {
  const priced = () => quoteAmount(trigger(), {}, { bill: BILL, rate: RATE });
  const ALLOC = {
    ok: true,
    address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    position: 7,
    remaining: 16,
    isLast: false,
    replay: false,
  };

  it('binds the address and builds the URI', () => {
    const q = attachPaymentUri(priced(), ALLOC, trigger());
    expect(q.status).toBe(QUOTE_STATUS.OK);
    expect(q.address).toBe(ALLOC.address);
    expect(q.addressPosition).toBe(7);
    expect(q.remaining).toBe(16);
    expect(q.uri).toBe(
      'bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?amount=0.00759075' +
        '&label=Alice%20via%20pay-for-a-friend&message=scmu%20697.11%20USD%20conf%20200734285107',
    );
  });

  it('flags the last address so more can be generated before the next bill', () => {
    const q = attachPaymentUri(priced(), { ...ALLOC, remaining: 0, isLast: true }, trigger());
    expect(q.status).toBe(QUOTE_STATUS.OK);
    expect(q.isLast).toBe(true);
  });

  it('carries the replay flag through, so a repeat is not read as a second bill', () => {
    const q = attachPaymentUri(priced(), { ...ALLOC, replay: true }, trigger());
    expect(q.replay).toBe(true);
  });

  it('refuses when the list is exhausted', () => {
    const q = attachPaymentUri(priced(), { ok: false, reason: 'address_list_exhausted', remaining: 0 }, trigger());
    expect(q.status).toBe(QUOTE_STATUS.LIST_EXHAUSTED);
    expect(q.uri).toBeNull();
  });

  it('refuses an address that fails its checksum at read time', () => {
    const q = attachPaymentUri(priced(), { ok: false, reason: 'invalid_address_in_db' }, trigger());
    expect(q.status).toBe(QUOTE_STATUS.BAD_ADDRESS);
    expect(q.uri).toBeNull();
  });

  it('leaves an already-refused quote untouched, and allocates nothing', () => {
    const refused = quoteAmount(trigger(), {}, { bill: BILL, rate: { ok: false } });
    expect(attachPaymentUri(refused, ALLOC, trigger())).toBe(refused);
  });
});
