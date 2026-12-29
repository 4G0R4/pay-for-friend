import { describe, it, expect } from 'vitest';
import { handleIncomingEmail } from '../src/ingest/handler.js';
import { QUOTE_STATUS } from '../src/settle/quote.js';
import { OUTCOMES } from '../src/ingest/classify.js';
import { verifyAddress } from '../src/settle/address.js';
import { allocateAddress } from '../src/store/bills.js';
import { fixtureBytes, fixtureText, ENVELOPES } from './helpers.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;

const ENV = {
  NTFY_URL: 'https://ntfy.sh/payforfriend-test',
  TRUSTED_AUTHSERV_IDS: 'mx.google.com',
};
const RATE = { ok: true, usdPerBtc: 90000, source: 'coinbase', asOf: '2026-11-29T20:14:02.000Z' };

/** A message double shaped like a Cloudflare EmailMessage. */
function message(name, { to = 'bills@payforfriend.com', raw = null } = {}) {
  const bytes = raw ?? fixtureBytes(name);
  return {
    from: ENVELOPES[name],
    to,
    raw: bytes,
    rawSize: bytes.length,
    forward: async () => {},
  };
}

/** Capture what was POSTed to ntfy. */
function capturingFetch() {
  const sent = [];
  return {
    sent,
    fetchImpl: async (url, init) => {
      sent.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    },
  };
}

async function run(name, { db, rate = RATE, env = ENV, msg = {} } = {}) {
  const { sent, fetchImpl } = capturingFetch();
  const result = await handleIncomingEmail(message(name, msg), env, { db, rate, fetchImpl });
  return { result, note: sent[0] ?? null };
}

function billedDb() {
  const db = memoryD1();
  seedBill(db, {
    id: 'scmu-john',
    routeId: 'scmu',
    // The address the biller writes to, taken from the fixture's To: header.
    recipient: 'john.smith@gmail.com',
    addresses: ADDRESSES,
  });
  return db;
}

describeSql('a real receipt becomes a payable bitcoin URI', () => {
  it('presents a bitcoin: URI the btc_payer can tap', async () => {
    const { result, note } = await run('scmu', { db: billedDb() });

    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.quote.status).toBe(QUOTE_STATUS.OK);

    // $697.11 at $90,000/BTC less a 2% spread in btc_payer's favour.
    expect(result.quote.sats).toBe(759075);
    expect(result.quote.address).toBe(ADDRESSES[0]);
    expect(verifyAddress(result.quote.address).ok).toBe(true);

    // NO Click target on a payment request: the whole notification would be
    // tappable, and a brush of the body would open a wallet with a payment
    // prefilled. The buttons are explicit instead.
    expect(note.headers.Click).toBeUndefined();

    const uri =
      `bitcoin:${ADDRESSES[0]}?amount=0.00759075` +
      '&label=Alice%20via%20pay-for-a-friend&message=scmu%20697.11%20USD%20conf%20200734285107';
    expect(note.headers.Actions).toContain(`view, Pay invoice, bluewallet:${uri}`);
    expect(note.headers.Actions).not.toContain('Copy invoice');
    // Mark paid is a link to this Worker, so it needs PUBLIC_BASE_URL, which
    // this ENV has none of. A missing base means no button, not a broken one.
    expect(note.headers.Actions).not.toContain('Mark paid');
    expect(note.body).toContain(uri);
    // Header values must be a single line of printable ASCII, verbatim.
    expect(note.headers.Actions).toMatch(/^[\x20-\x7e]+$/);

    // And again as text, because a tap is not guaranteed to reach a wallet:
    // which app claims `bitcoin:` is undefined on iOS when several are
    // installed, and nothing happens at all if none is.
    expect(note.body).toContain(ADDRESSES[0]);
    expect(note.body).toContain('Send 0.00759075 BTC (759,075 sats)');
    expect(note.body).toContain('Rate: $90,000/BTC (Coinbase)');
    expect(note.body).toContain("Spread 2.00% in btc_payer's favour");
    expect(note.headers.Title).toContain('759,075 sats');
  });

  it('tells the btc_payer how many addresses are left', async () => {
    const { note } = await run('scmu', { db: billedDb() });
    expect(note.body).toContain('2 addresses left');
  });

  it('shouts when it hands out the last address', async () => {
    const db = memoryD1();
    seedBill(db, {
      id: 'scmu-john',
      routeId: 'scmu',
      recipient: 'john.smith@gmail.com',
      addresses: [ADDRESSES[0]],
    });
    const { note } = await run('scmu', { db });
    expect(note.body).toContain('THAT WAS THE LAST ADDRESS');
    expect(note.body).toContain('Generate new addresses');
    expect(note.headers.Title).toContain('LAST ADDRESS');
    // Max priority: this one needs acting on before the next bill arrives.
    expect(note.headers.Priority).toBe('5');
  });

  it('re-presents the same address for a re-delivered receipt', async () => {
    const db = billedDb();
    const first = await run('scmu', { db });
    const again = await run('scmu', { db });
    expect(again.result.quote.address).toBe(first.result.quote.address);
    expect(again.result.quote.replay).toBe(true);
    expect(again.note.body).toContain('same address as before, pay once');
    // Crucially, the list was charged once, not twice.
    expect(again.result.quote.remaining).toBe(2);
  });

  it('records the request in the audit log', async () => {
    const db = billedDb();
    const rows = [];
    const { fetchImpl } = capturingFetch();
    await handleIncomingEmail(message('scmu'), ENV, {
      db,
      rate: RATE,
      fetchImpl,
      events: { append: (r) => (rows.push(r), { recorded: true }) },
    });
    expect(rows[0].quote).toMatchObject({
      status: QUOTE_STATUS.OK,
      billId: 'scmu-john',
      sats: 759075,
      address: ADDRESSES[0],
    });
  });
});

describeSql('refusals never produce a URI, and always say why', () => {
  it('no bill for this biller and recipient', async () => {
    const { result, note } = await run('scmu', { db: memoryD1() });
    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.quote.status).toBe(QUOTE_STATUS.NO_BILL);
    expect(note.headers.Click).toBeUndefined();
    expect(note.body).toContain('NO payment request');
    expect(note.body).toContain('no bill configured');
    expect(note.headers.Title).toContain('NO REQUEST');
  });

  it('a receipt addressed to someone else does not settle against this bill', async () => {
    // The whole point of keying on the recipient: one biller template, many
    // people, and a receipt must only ever pay its own bill's addresses.
    const db = memoryD1();
    seedBill(db, {
      id: 'scmu-jane',
      routeId: 'scmu',
      recipient: 'jane@gmail.com',
      addresses: ADDRESSES,
    });
    const { result } = await run('scmu', { db });
    expect(result.quote.status).toBe(QUOTE_STATUS.NO_BILL);
    expect(result.quote.uri).toBeNull();
  });

  it('rate outage: no request, and NO address consumed', async () => {
    const db = billedDb();
    const { result, note } = await run('scmu', { db, rate: { ok: false, error: 'http_503' } });
    expect(result.quote.status).toBe(QUOTE_STATUS.NO_RATE);
    expect(note.body).toContain('BTC/USD rate unavailable');

    // The decisive check: the list is untouched, so an outage costs a
    // notification rather than an address.
    const after = await allocateAddress(db, { billId: 'scmu-john', dedupeKey: 'probe' });
    expect(after).toMatchObject({ ok: true, position: 1, address: ADDRESSES[0] });
  });

  it('an absurd rate is capped, and NO address consumed', async () => {
    const db = billedDb();
    const { result, note } = await run('scmu', { db, rate: { ...RATE, usdPerBtc: 90 } });
    expect(result.quote.status).toBe(QUOTE_STATUS.OVER_MAX);
    expect(note.body).toContain('above MAX_SETTLEMENT_SATS');
    const after = await allocateAddress(db, { billId: 'scmu-john', dedupeKey: 'probe' });
    expect(after.position).toBe(1);
  });

  it('exhausted list: says new addresses are needed', async () => {
    const db = memoryD1();
    seedBill(db, {
      id: 'scmu-john',
      routeId: 'scmu',
      recipient: 'john.smith@gmail.com',
      addresses: [],
    });
    const { result, note } = await run('scmu', { db });
    expect(result.quote.status).toBe(QUOTE_STATUS.LIST_EXHAUSTED);
    expect(note.headers.Click).toBeUndefined();
    expect(note.body).toContain('NO ADDRESSES LEFT');
    expect(note.headers.Priority).toBe('5');
  });

  it('a held receipt is never quoted, even with a bill and a rate ready', async () => {
    // DKIM unverified. The gate that decides this is upstream of settlement,
    // and settlement must not second-guess it.
    const { result, note } = await run('scmu', {
      db: billedDb(),
      env: { ...ENV, TRUSTED_AUTHSERV_IDS: '' },
    });
    expect(result.outcome).toBe(OUTCOMES.HELD);
    expect(result.quote.status).toBe(QUOTE_STATUS.NOT_A_TRIGGER);
    expect(note.headers.Click).toBeUndefined();
    expect(note.body).not.toContain('bitcoin:');
  });

  it('an advance notice is never quoted', async () => {
    const db = memoryD1();
    seedBill(db, {
      id: 'sunrun-john',
      routeId: 'sunrun',
      recipient: 'john.smith@gmail.com',
      addresses: ADDRESSES,
    });
    const { result, note } = await run('sunrun', { db });
    expect(result.outcome).toBe(OUTCOMES.EXPECTATION);
    expect(result.quote.status).toBe(QUOTE_STATUS.NOT_A_TRIGGER);
    expect(note.body).not.toContain('bitcoin:');
  });

  it('unmatched mail is silent and never reaches the rate API', async () => {
    let rateCalls = 0;
    const raw = new TextEncoder().encode(
      fixtureText('scmu').replace(
        'From: scmu@utilities.santacruzca.gov',
        'From: stranger@example.com',
      ),
    );
    const result = await handleIncomingEmail(
      message('scmu', { raw }),
      ENV,
      {
        db: billedDb(),
        // Counts RATE calls only: unmatched mail does publish a notification
        // now, and that POST must not be mistaken for a price lookup.
        fetchImpl: async (url) => {
          if (String(url).includes('ntfy')) return { ok: true, status: 200 };
          rateCalls += 1;
          return { ok: true, status: 200, json: async () => ({ data: { amount: '90000' } }) };
        },
      },
    );
    expect(result.outcome).toBe(OUTCOMES.IGNORED);
    // Reported, but with nothing to pay: no quote, so no URI and no settlement.
    expect(result.notification.notified).toBe(true);
    expect(result.quote.status).toBe(QUOTE_STATUS.NOT_A_TRIGGER);
    expect(result.quote.uri).toBeNull();
    // The routed address is public, so unmatched mail must not let anyone make
    // this Worker call a third-party API on demand.
    expect(rateCalls).toBe(0);
  });
});

describeSql('recipient matching', () => {
  it('matches a plus-tagged recipient against the untagged bill', async () => {
    const db = memoryD1();
    seedBill(db, {
      id: 'scmu-john',
      routeId: 'scmu',
      recipient: 'john.smith@gmail.com',
      addresses: ADDRESSES,
    });
    const raw = new TextEncoder().encode(
      fixtureText('scmu')
        .replace('Delivered-To: john.smith@gmail.com', 'Delivered-To: x@y.com')
        .replace('To: john.smith@gmail.com', 'To: john.smith+scmu@gmail.com'),
    );
    const { result } = await run('scmu', { db, msg: { raw } });
    expect(result.quote.status).toBe(QUOTE_STATUS.OK);
  });
});

describeSql('the documented dry run', () => {
  it('produces a real payment request on the diagnostic test route', async () => {
    // docs/operations.md tells you to load a bill on the `test` route and email
    // yourself, to check that the bitcoin: link opens your actual wallet. If
    // that stops working, the instructions are wrong.
    const db = memoryD1();
    seedBill(db, {
      id: 'test-me',
      routeId: 'test',
      recipient: 'john.smith@gmail.com',
      addresses: ADDRESSES,
    });
    const { sent, fetchImpl } = capturingFetch();
    const bytes = fixtureBytes('test');
    const result = await handleIncomingEmail(
      {
        from: 'john.sender@gmail.com',
        to: 'bills@payforfriend.com',
        raw: bytes,
        rawSize: bytes.length,
        forward: async () => {},
      },
      { ...ENV, ENABLE_TEST_ROUTE: '1' },
      { db, rate: RATE, fetchImpl },
    );

    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.quote.status).toBe(QUOTE_STATUS.OK);
    // $99.99 at $90,000/BTC less 2%.
    expect(result.quote.sats).toBe(108878);
    expect(sent[0].headers.Click).toBeUndefined();
    expect(sent[0].headers.Actions).toMatch(/view, Pay invoice, bluewallet:bitcoin:bc1/);
  });
});
