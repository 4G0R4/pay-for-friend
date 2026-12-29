import { describe, it, expect } from 'vitest';
import { fetchSpotRate, SOURCES, MIN_PLAUSIBLE_USD, MAX_PLAUSIBLE_USD } from '../src/rates/spot.js';

const jsonResponse = (body, ok = true, status = 200) => ({
  ok,
  status,
  json: async () => body,
});

const COINBASE = { data: { base: 'BTC', currency: 'USD', amount: '91240.37' } };
const KRAKEN = { result: { XXBTZUSD: { c: ['91240.40000', '0.001'] } } };

describe('fetchSpotRate', () => {
  it('reads the coinbase spot price by default', async () => {
    const calls = [];
    const rate = await fetchSpotRate(
      {},
      {
        fetchImpl: async (url, init) => {
          calls.push({ url, init });
          return jsonResponse(COINBASE);
        },
      },
    );
    expect(rate).toMatchObject({ ok: true, usdPerBtc: 91240.37, source: 'coinbase' });
    expect(rate.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(calls[0].url).toBe(SOURCES.coinbase.url);
    // A hung upstream must not hold the Email Worker open for its whole budget.
    expect(calls[0].init.signal).toBeTruthy();
  });

  it('reads kraken when asked', async () => {
    const rate = await fetchSpotRate(
      { RATE_SOURCE: 'kraken' },
      { fetchImpl: async () => jsonResponse(KRAKEN) },
    );
    expect(rate).toMatchObject({ ok: true, usdPerBtc: 91240.4, source: 'kraken' });
  });

  it('refuses an unknown source instead of silently falling back', async () => {
    const rate = await fetchSpotRate(
      { RATE_SOURCE: 'some-guy-on-telegram' },
      { fetchImpl: async () => jsonResponse(COINBASE) },
    );
    expect(rate).toMatchObject({ ok: false, error: 'unknown_rate_source' });
  });

  it('reports an HTTP failure rather than throwing', async () => {
    const rate = await fetchSpotRate({}, { fetchImpl: async () => jsonResponse({}, false, 503) });
    expect(rate).toMatchObject({ ok: false, error: 'http_503' });
  });

  it('reports a network failure rather than throwing', async () => {
    const rate = await fetchSpotRate({}, {
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    expect(rate.ok).toBe(false);
    expect(rate.error).toContain('ECONNREFUSED');
  });

  it('refuses a response it cannot read', async () => {
    for (const body of [{}, { data: {} }, { data: { amount: 'not a number' } }, null]) {
      const rate = await fetchSpotRate({}, { fetchImpl: async () => jsonResponse(body) });
      expect(rate).toMatchObject({ ok: false, error: 'unparseable_rate' });
    }
  });

  it('refuses an implausible price', async () => {
    // A wrong pair or a mangled response can look like a perfectly good number.
    // Catching it here means the quote never has to reason about it.
    for (const amount of [String(MIN_PLAUSIBLE_USD - 1), String(MAX_PLAUSIBLE_USD + 1), '0', '-5']) {
      const rate = await fetchSpotRate({}, {
        fetchImpl: async () => jsonResponse({ data: { amount } }),
      });
      expect(rate.ok).toBe(false);
      expect(rate.error).toMatch(/implausible_rate|unparseable_rate/);
    }
  });

  it('throws nothing even when json parsing blows up', async () => {
    const rate = await fetchSpotRate({}, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('invalid json');
        },
      }),
    });
    expect(rate).toMatchObject({ ok: false, error: 'invalid json' });
  });
});
