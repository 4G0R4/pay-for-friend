import { describe, it, expect } from 'vitest';
import { parseLnAddress, isLnAddress } from '../src/settle/lnaddress.js';
import { parseInvoice, invoiceMatches } from '../src/settle/bolt11.js';
import { fetchInvoice } from '../src/settle/lnurl.js';
import { handleIncomingEmail } from '../src/ingest/handler.js';
import { runReminders } from '../src/settle/reminders.js';
import { runDueChecks } from '../src/settle/due.js';
import { listSettlements } from '../src/store/settlements.js';
import { allocateAddress } from '../src/store/bills.js';
import { QUOTE_STATUS } from '../src/settle/quote.js';
import { OUTCOMES } from '../src/ingest/classify.js';
import { fixtureBytes, ENVELOPES } from './helpers.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;

/** BOLT11 spec test vector: 2500u = 250,000 sats on mainnet. */
const INV_250K =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';
const INV_NO_AMOUNT =
  'lnbc1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq8rkx3yf5tcsyz3d73gafnh3cax9rn449d9p5uxz9ezhhypd0elx87sjle52x86fux2ypatgddc6k63n7erqz25le42c4u4ecky03ylcqca784w';

describe('parseLnAddress', () => {
  it('resolves to the LUD-16 well-known URL', () => {
    expect(parseLnAddress('paulo@walletofsatoshi.com')).toEqual({
      ok: true,
      user: 'paulo',
      domain: 'walletofsatoshi.com',
      address: 'paulo@walletofsatoshi.com',
      url: 'https://walletofsatoshi.com/.well-known/lnurlp/paulo',
    });
  });

  it('refuses uppercase rather than folding it', () => {
    // The receiving service treats the username as opaque; quietly lowercasing
    // could resolve to a different account than the operator typed.
    expect(parseLnAddress('Paulo@walletofsatoshi.com')).toEqual({ ok: false, reason: 'not_lowercase' });
  });

  it('refuses anything that would make a URL we should not fetch', () => {
    const cases = [
      ['paulo@localhost', 'bad_domain'],
      ['paulo@127.0.0.1', 'bad_domain'],
      ['paulo@walletofsatoshi.com:8080', 'bad_domain'],
      ['pa ulo@walletofsatoshi.com', 'contains_whitespace'],
      ['paulo@@walletofsatoshi.com', 'need_exactly_one_at'],
      ['paulo', 'need_exactly_one_at'],
      ['../etc@walletofsatoshi.com', 'bad_username'],
      ['..@walletofsatoshi.com', 'bad_username'],
      ['pa/ulo@walletofsatoshi.com', 'bad_username'],
      ['', 'not_a_string'],
    ];
    for (const [address, reason] of cases) {
      expect(parseLnAddress(address), address).toEqual({ ok: false, reason });
    }
    expect(isLnAddress('paulo@walletofsatoshi.com')).toBe(true);
    expect(isLnAddress(null)).toBe(false);
  });
});

describe('parseInvoice', () => {
  it('reads the amount out of the human-readable part', () => {
    expect(parseInvoice(INV_250K)).toEqual({
      ok: true,
      network: 'mainnet',
      msat: 250_000_000,
      sats: 250_000,
    });
  });

  it('accepts a no-amount invoice but reports it as having none', () => {
    expect(parseInvoice(INV_NO_AMOUNT)).toMatchObject({ ok: true, msat: null, sats: null });
  });

  it('catches a mangled invoice by its checksum', () => {
    expect(parseInvoice(`${INV_250K.slice(0, -1)}q`)).toEqual({ ok: false, reason: 'bad_checksum' });
    expect(parseInvoice(INV_250K.slice(0, -4))).toMatchObject({ ok: false });
  });

  it('refuses malformed input rather than guessing', () => {
    for (const bad of ['', 'nope', 'lnbc', `LN${INV_250K.slice(2)}`, 'xxbc2500u1abcdefghij']) {
      expect(parseInvoice(bad).ok, String(bad).slice(0, 12)).toBe(false);
    }
  });
});

describe('invoiceMatches: the check LUD-06 assigns to the wallet', () => {
  it('passes only for the exact amount on mainnet', () => {
    expect(invoiceMatches(INV_250K, 250_000)).toEqual({ ok: true });
  });

  it('refuses an invoice for a different amount', () => {
    // The whole reason this exists: a hostile or compromised LNURL endpoint
    // could otherwise return an invoice for any sum and it would reach the
    // phone looking authoritative.
    const out = invoiceMatches(INV_250K, 424_911);
    expect(out.ok).toBe(false);
    expect(out.reason).toContain('invoice_amount_mismatch');
  });

  it('refuses an invoice with no amount, which would not prefill', () => {
    expect(invoiceMatches(INV_NO_AMOUNT, 250_000)).toEqual({
      ok: false,
      reason: 'invoice_has_no_amount',
    });
  });
});

describe('fetchInvoice', () => {
  const lnurlp = (over = {}) => ({
    tag: 'payRequest',
    callback: 'https://walletofsatoshi.com/api/v1/lnurl/payreq/abc',
    minSendable: 1000,
    maxSendable: 100_000_000_000,
    metadata: '[["text/plain","pay paulo"]]',
    ...over,
  });
  const serve = (first, second) => {
    const calls = [];
    return {
      calls,
      fetchImpl: async (url) => {
        calls.push(url);
        const body = url.includes('.well-known') ? first : second;
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    };
  };

  it('does the two-step round trip and returns a verified invoice', async () => {
    const { calls, fetchImpl } = serve(lnurlp(), { pr: INV_250K, routes: [] });
    const out = await fetchInvoice('paulo@walletofsatoshi.com', 250_000, { fetchImpl });
    expect(out).toMatchObject({ ok: true, invoice: INV_250K, domain: 'walletofsatoshi.com' });
    expect(calls[0]).toBe('https://walletofsatoshi.com/.well-known/lnurlp/paulo');
    // Amount goes to the callback in MILLISATS.
    expect(calls[1]).toContain('amount=250000000');
  });

  it('rejects an invoice whose amount does not match', async () => {
    const { fetchImpl } = serve(lnurlp(), { pr: INV_250K, routes: [] });
    const out = await fetchInvoice('paulo@walletofsatoshi.com', 424_911, { fetchImpl });
    expect(out.ok).toBe(false);
    expect(out.reason).toContain('invoice_amount_mismatch');
  });

  it('honours the advertised send limits', async () => {
    const low = serve(lnurlp({ minSendable: 1_000_000_000 }), { pr: INV_250K });
    expect(await fetchInvoice('paulo@walletofsatoshi.com', 250_000, { fetchImpl: low.fetchImpl }))
      .toMatchObject({ ok: false, reason: 'below_min_sendable:1000000_sats' });
    const high = serve(lnurlp({ maxSendable: 1000 }), { pr: INV_250K });
    expect(await fetchInvoice('paulo@walletofsatoshi.com', 250_000, { fetchImpl: high.fetchImpl }))
      .toMatchObject({ ok: false, reason: 'above_max_sendable:1_sats' });
  });

  it('reports a provider error reported with HTTP 200', async () => {
    const { fetchImpl } = serve({ status: 'ERROR', reason: 'user not found' }, {});
    const out = await fetchInvoice('nobody@walletofsatoshi.com', 1000, { fetchImpl });
    expect(out.ok).toBe(false);
    expect(out.reason).toContain('user not found');
  });

  it('refuses a callback that is not plain https', async () => {
    for (const callback of [
      'http://walletofsatoshi.com/cb',
      'https://user:pass@walletofsatoshi.com/cb',
      'https://walletofsatoshi.com:8080/cb',
      'not a url',
    ]) {
      const { fetchImpl } = serve(lnurlp({ callback }), { pr: INV_250K });
      const out = await fetchInvoice('paulo@walletofsatoshi.com', 250_000, { fetchImpl });
      expect(out, callback).toMatchObject({ ok: false, reason: 'lnurlp_bad_callback' });
    }
  });

  it('refuses a response that is not a payRequest', async () => {
    const { fetchImpl } = serve({ tag: 'withdrawRequest' }, {});
    expect(await fetchInvoice('paulo@walletofsatoshi.com', 1000, { fetchImpl })).toMatchObject({
      ok: false,
      reason: 'lnurlp_not_pay_request',
    });
  });

  it('never throws on a network failure', async () => {
    const out = await fetchInvoice('paulo@walletofsatoshi.com', 1000, {
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(out.ok).toBe(false);
    expect(out.reason).toContain('ECONNREFUSED');
  });

  it('reports an HTTP failure at either step', async () => {
    const bad = async () => ({ ok: false, status: 503, text: async () => '' });
    expect(await fetchInvoice('paulo@walletofsatoshi.com', 1000, { fetchImpl: bad })).toMatchObject({
      ok: false,
      reason: 'lnurlp_http_503',
    });
  });
});

describeSql('end to end on the Lightning rail', () => {
  const ENV = {
    NTFY_URL: 'https://ntfy.sh/t',
    TRUSTED_AUTHSERV_IDS: 'mx.google.com',
    PUBLIC_BASE_URL: 'https://payforfriend.com',
  };
  const RATE = { ok: true, usdPerBtc: 90000, source: 'coinbase', asOf: '2026-12-01T00:00:00.000Z' };
  const LN = 'paulo@walletofsatoshi.com';

  /**
   * A BOLT11 invoice cannot be minted by a test — it carries a signature. So
   * the happy path uses the spec vector's own 250,000-sat invoice and prices
   * the receipt to match it: $697.11 at $273,267/BTC, less the 2% spread, is
   * exactly 250,000 sats. The amount check is therefore exercised for real
   * rather than stubbed past.
   */
  const RATE_250K = { ok: true, usdPerBtc: 273267, source: 'coinbase', asOf: '2026-12-01T00:00:00.000Z' };

  function lnDb() {
    const db = memoryD1();
    db.sqlite
      .prepare(
        `INSERT INTO bills (id, route_id, recipient_email, proxy_payer, btc_payer,
                            active, ln_address, created_at)
         VALUES ('scmu-ln','scmu','john.smith@gmail.com','Paulo','V',1,?,'2026-12-01T00:00:00Z')`,
      )
      .run(LN);
    return db;
  }

  function capturing(invoice = INV_250K) {
    const sent = [];
    return {
      sent,
      fetchImpl: async (url, init) => {
        if (url.includes('.well-known')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ tag: 'payRequest', callback: 'https://walletofsatoshi.com/cb', minSendable: 1000, maxSendable: 100_000_000_000, metadata: '[["text/plain","x"]]' }) };
        }
        if (url.includes('/cb')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ pr: invoice }) };
        }
        sent.push({ url, headers: init.headers, body: init.body });
        return { ok: true, status: 200 };
      },
    };
  }

  it('presents a payable lightning: URI with the amount prefilled', async () => {
    const db = lnDb();
    const { sent, fetchImpl } = capturing();
    const bytes = fixtureBytes('scmu');
    const result = await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE_250K, fetchImpl },
    );

    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.quote.status).toBe(QUOTE_STATUS.OK);
    expect(result.quote.rail).toBe('lightning');
    expect(result.quote.sats).toBe(250_000);
    expect(result.quote.uri).toBe(`lightning:${INV_250K}`);

    // Lightning opens STRIKE, not Blue Wallet, and Strike takes the bare
    // BOLT11 with no `lightning:` in between.
    expect(sent[0].headers.Click).toBeUndefined();
    expect(sent[0].headers.Actions).toContain(`view, Pay invoice, strike:${INV_250K}`);
    // No copy button: ntfy's `copy` action is filtered out by the iOS client.
    // The bare invoice is in the body, which is where copying happens.
    expect(sent[0].headers.Actions).not.toContain('Copy invoice');
    expect(sent[0].body).toContain(`lightning:${INV_250K}`);
    expect(sent[0].body).toContain('To paulo@walletofsatoshi.com (Lightning)');
    expect(sent[0].body).toContain('250,000 sats');
    // An invoice expires, and saying so stops a stale tap reading as a wrong
    // amount.
    expect(sent[0].body).toContain('expires');
    // No address list means no position and no runway warnings.
    expect(sent[0].body).not.toContain('[#');
    expect(sent[0].body).not.toContain('addresses left');
  });

  it('records the rail and the Lightning Address on the settlement', async () => {
    const db = lnDb();
    const { fetchImpl } = capturing();
    const bytes = fixtureBytes('scmu');
    await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE_250K, fetchImpl },
    );
    const [row] = (await listSettlements(db)).rows;
    expect(row).toMatchObject({
      rail: 'lightning',
      address: LN,
      sats: 250_000,
      address_position: null,
      status: 'unpaid',
    });
  });

  it('fetches a FRESH invoice on every reminder, for the same frozen amount', async () => {
    // The stored invoice has expired by then. Re-sending it would hand the
    // payer something unpayable; re-quoting would change what is owed.
    const db = lnDb();
    const first = capturing();
    const bytes = fixtureBytes('scmu');
    await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE_250K, fetchImpl: first.fetchImpl, now: () => new Date('2026-12-01T18:00:00Z') },
    );

    let lnurlCalls = 0;
    const sent = [];
    const run = await runReminders(ENV, {
      db,
      now: () => new Date('2026-12-02T17:00:00Z'),
      fetchImpl: async (url, init) => {
        if (url.includes('walletofsatoshi')) {
          lnurlCalls += 1;
          const body = url.includes('.well-known')
            ? { tag: 'payRequest', callback: 'https://walletofsatoshi.com/cb', minSendable: 1000, maxSendable: 100_000_000_000, metadata: '[["text/plain","x"]]' }
            : { pr: INV_250K };
          return { ok: true, status: 200, text: async () => JSON.stringify(body) };
        }
        sent.push({ url, headers: init.headers, body: init.body });
        return { ok: true, status: 200 };
      },
    });

    expect(run.sent).toBe(1);
    expect(lnurlCalls).toBe(2); // the well-known lookup and the callback
    expect(sent[0].headers.Actions).toContain(`view, Pay invoice, strike:${INV_250K}`);
    // The figure never moved.
    expect(sent[0].body).toContain('250,000 sats');
    expect(sent[0].body).toContain('paulo@walletofsatoshi.com');
  });

  it('sends no reminder at all when a fresh invoice cannot be had', async () => {
    // Better silence today and a retry tomorrow than a dead invoice on a phone.
    const db = lnDb();
    const { fetchImpl } = capturing();
    const bytes = fixtureBytes('scmu');
    await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE_250K, fetchImpl, now: () => new Date('2026-12-01T18:00:00Z') },
    );

    const sent = [];
    const run = await runReminders(ENV, {
      db,
      now: () => new Date('2026-12-02T17:00:00Z'),
      fetchImpl: async (url, init) => {
        if (url.includes('walletofsatoshi')) throw new Error('ETIMEDOUT');
        sent.push({ url, init });
        return { ok: true, status: 200 };
      },
    });
    expect(run).toMatchObject({ sent: 0, failed: 1 });
    expect(sent).toHaveLength(0);
    expect(run.results[0].error).toContain('invoice:');
    // Nothing consumed, and the reminder counter did not advance.
    const [row] = (await listSettlements(db)).rows;
    expect(row.reminders).toBe(0);
  });

  it('refuses when the provider returns the wrong amount, consuming nothing', async () => {
    // The receipt prices at 759,075 sats; the stub always returns a 250,000-sat
    // invoice, so the mismatch check must fire.
    const db = lnDb();
    const { sent, fetchImpl } = capturing();
    const bytes = fixtureBytes('scmu');
    const result = await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE, fetchImpl },
    );
    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.quote.status).toBe(QUOTE_STATUS.NO_INVOICE);
    expect(result.quote.invoiceError).toContain('invoice_amount_mismatch');
    expect(sent[0].headers.Click).toBeUndefined();
    expect(sent[0].body).toContain('could not get a Lightning invoice');
  });

  it('never touches the on-chain address list', async () => {
    const db = lnDb();
    // Give the same bill some on-chain addresses anyway; the Lightning path
    // must not spend one.
    ADDRESSES.forEach((a, i) =>
      db.sqlite.prepare('INSERT INTO bill_addresses (bill_id, position, address) VALUES (?,?,?)').run('scmu-ln', i + 1, a),
    );
    const { fetchImpl } = capturing();
    const bytes = fixtureBytes('scmu');
    await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE, fetchImpl },
    );
    const probe = await allocateAddress(db, { billId: 'scmu-ln', dedupeKey: 'probe' });
    expect(probe).toMatchObject({ ok: true, position: 1 });
  });

  it('reports a provider outage without guessing', async () => {
    const db = lnDb();
    const sent = [];
    const bytes = fixtureBytes('scmu');
    const result = await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      {
        db,
        rate: RATE,
        fetchImpl: async (url, init) => {
          if (url.includes('walletofsatoshi')) throw new Error('ETIMEDOUT');
          sent.push({ url, headers: init.headers, body: init.body });
          return { ok: true, status: 200 };
        },
      },
    );
    expect(result.quote.status).toBe(QUOTE_STATUS.NO_INVOICE);
    expect(result.quote.invoiceError).toContain('ETIMEDOUT');
    expect(sent[0].headers.Click).toBeUndefined();
  });

  it('uses the Lightning floor, not the on-chain dust floor', async () => {
    // 1,000 sats of dust is an on-chain concern; Lightning moves one sat.
    const { resolvePolicy } = await import('../src/settle/quote.js');
    expect(resolvePolicy({}, { ln_address: LN }).minSats).toBe(1);
    expect(resolvePolicy({}, {}).minSats).toBe(1000);
    expect(resolvePolicy({}, { ln_address: LN }).rail).toBe('lightning');
  });
});
