import { describe, it, expect } from 'vitest';
import { handleIncomingEmail } from '../src/ingest/handler.js';
import { runDueChecks } from '../src/settle/due.js';
import { listChecks, dueChecks } from '../src/store/checks.js';
import { allocateAddress } from '../src/store/bills.js';
import { QUOTE_STATUS } from '../src/settle/quote.js';
import { OUTCOMES } from '../src/ingest/classify.js';
import { fixtureBytes, ENVELOPES } from './helpers.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;

const ENV = {
  NTFY_URL: 'https://ntfy.sh/payforfriend-test',
  TRUSTED_AUTHSERV_IDS: 'mx.google.com',
};
const RATE = { ok: true, usdPerBtc: 90000, source: 'coinbase', asOf: '2026-11-29T20:14:02.000Z' };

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

function sunrunDb({ addresses = ADDRESSES } = {}) {
  const db = memoryD1();
  seedBill(db, {
    id: 'sunrun-john',
    routeId: 'sunrun',
    recipient: 'john.smith@gmail.com',
    addresses,
  });
  return db;
}

/** Deliver the real Sunrun advance notice. */
async function deliverNotice(db, { fetchImpl }) {
  const bytes = fixtureBytes('sunrun');
  return handleIncomingEmail(
    {
      from: ENVELOPES.sunrun,
      to: 'bills@payforfriend.com',
      raw: bytes,
      rawSize: bytes.length,
      forward: async () => {},
    },
    ENV,
    { db, rate: RATE, fetchImpl },
  );
}

describeSql('phase 1: the advance notice is a heads up only', () => {
  it('records an expectation and books the check, with no payment request', async () => {
    const db = sunrunDb();
    const { sent, fetchImpl } = capturingFetch();
    const result = await deliverNotice(db, { fetchImpl });

    expect(result.outcome).toBe(OUTCOMES.EXPECTATION);
    expect(result.facts.scheduled_date).toBe('2026-12-01');
    expect(result.facts.total_charged_cents).toBe(25834);

    // Settlement is deferred: the charge has not happened yet, and paying now
    // would send bitcoin before the ACH clears.
    expect(result.quote.status).toBe(QUOTE_STATUS.NOT_A_TRIGGER);
    expect(sent[0].headers.Click).toBeUndefined();
    expect(sent[0].body).not.toContain('bitcoin:');

    // Booked for the day AFTER the stated date.
    expect(result.scheduledCheck).toMatchObject({ ok: true, scheduled: true, dueOn: '2026-12-01' });
  });

  it('tells the btc_payer when the request will arrive, so silence is not a bug', async () => {
    const db = sunrunDb();
    const { sent, fetchImpl } = capturingFetch();
    await deliverNotice(db, { fetchImpl });
    expect(sent[0].body).toContain('No payment request yet - this is only a heads up.');
    expect(sent[0].body).toContain('You will get one on 2026-12-01');
    expect(sent[0].headers.Title).toContain('Scheduled');
  });

  it('consumes no address', async () => {
    const db = sunrunDb();
    const { fetchImpl } = capturingFetch();
    await deliverNotice(db, { fetchImpl });
    const probe = await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: 'probe' });
    expect(probe).toMatchObject({ ok: true, position: 1 });
  });

  it('books nothing twice when the notice is re-delivered', async () => {
    const db = sunrunDb();
    const { fetchImpl } = capturingFetch();
    await deliverNotice(db, { fetchImpl });
    const second = await deliverNotice(db, { fetchImpl });
    expect(second.scheduledCheck).toMatchObject({ duplicate: true, scheduled: false });
    expect((await listChecks(db)).rows).toHaveLength(1);
  });

  it('does not book a check for a confirmation-type biller', async () => {
    // scmu settles on arrival; a scheduled check would double-pay it.
    const db = memoryD1();
    seedBill(db, { id: 'scmu-john', routeId: 'scmu', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
    const { fetchImpl } = capturingFetch();
    const bytes = fixtureBytes('scmu');
    const result = await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE, fetchImpl },
    );
    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.scheduledCheck).toBeNull();
    expect((await listChecks(db)).rows).toHaveLength(0);
  });
});

describeSql('phase 2: the cron presents the request on the stated date', () => {
  async function noticed(opts) {
    const db = sunrunDb(opts);
    const { fetchImpl } = capturingFetch();
    await deliverNotice(db, { fetchImpl });
    return db;
  }

  it('stays silent before the stated date', async () => {
    const db = await noticed();
    const { sent, fetchImpl } = capturingFetch();
    const run = await runDueChecks(ENV, { db, rate: RATE, fetchImpl, now: () => new Date('2026-11-30T15:00:00Z') });
    expect(run).toMatchObject({ ok: true, fired: 0 });
    expect(sent).toHaveLength(0);
  });

  it('fires ON the stated date, not the day after', async () => {
    const db = await noticed();
    const { sent, fetchImpl } = capturingFetch();
    const run = await runDueChecks(ENV, { db, rate: RATE, fetchImpl, now: () => new Date('2026-12-01T15:00:00Z') });
    expect(run.fired).toBe(1);
    expect(sent[0].headers.Title).toContain('CONFIRM FIRST');
  });

  it('publishes a payable request, telling the payer to confirm in the portal first', async () => {
    const db = await noticed();
    const { sent, fetchImpl } = capturingFetch();
    const run = await runDueChecks(ENV, { db, rate: RATE, fetchImpl, now: () => new Date('2026-12-01T15:00:00Z') });

    expect(run.fired).toBe(1);
    expect(run.results[0]).toMatchObject({
      quoteStatus: QUOTE_STATUS.OK,
      billId: 'sunrun-john',
      address: ADDRESSES[0],
      notified: true,
      status: 'fired',
    });

    const note = sent[0];
    // $258.34 at $90,000/BTC less the 2% spread.
    expect(note.body).toContain('Send 0.00281303 BTC (281,303 sats)');
    const uri =
      `bitcoin:${ADDRESSES[0]}?amount=0.00281303` +
      '&label=Alice%20via%20pay-for-a-friend&message=sunrun%20258.34%20USD';
    expect(note.headers.Click).toBeUndefined();
    expect(note.headers.Actions).not.toContain('Copy invoice');
    expect(note.headers.Actions).toContain(`view, Pay invoice, bluewallet:${uri}`);

    // The instruction is the load-bearing part: this carries a working payment
    // link for a charge nothing has confirmed happened.
    expect(note.headers.Title).toContain('CONFIRM FIRST');
    expect(note.body).toContain('1. CHECK: mySunrun -> Billing -> payment history');
    expect(note.body).toContain('Only pay if the payment shows as received or posted');
    expect(note.body).toContain('Do NOT pay');
    expect(note.body).toContain('said it would withdraw $258.34 on 2026-12-01');
    // The warning comes BEFORE the amount and the link.
    expect(note.body.indexOf('CHECK:')).toBeLessThan(note.body.indexOf('Send 0.00281303'));
    expect(note.headers.Priority).toBe('5');
  });

  it('fires only once', async () => {
    const db = await noticed();
    const first = capturingFetch();
    await runDueChecks(ENV, { db, rate: RATE, fetchImpl: first.fetchImpl, now: () => new Date('2026-12-01T15:00:00Z') });
    const second = capturingFetch();
    const again = await runDueChecks(ENV, { db, rate: RATE, fetchImpl: second.fetchImpl, now: () => new Date('2026-12-02T15:00:00Z') });
    expect(again.fired).toBe(0);
    expect(second.sent).toHaveLength(0);
  });

  it('catches up after a missed run, using the stated date not today', async () => {
    const db = await noticed();
    const { sent, fetchImpl } = capturingFetch();
    const run = await runDueChecks(ENV, { db, rate: RATE, fetchImpl, now: () => new Date('2026-12-09T15:00:00Z') });
    expect(run.fired).toBe(1);
    expect(sent[0].body).toContain('on 2026-12-01');
  });

  it('retries tomorrow with the SAME address when the notification fails', async () => {
    const db = await noticed();
    const failing = { fetchImpl: async () => { throw new Error('ntfy down'); } };
    const first = await runDueChecks(ENV, { db, rate: RATE, ...failing, now: () => new Date('2026-12-01T15:00:00Z') });
    expect(first).toMatchObject({ fired: 0, failed: 1 });

    const retry = capturingFetch();
    const second = await runDueChecks(ENV, { db, rate: RATE, fetchImpl: retry.fetchImpl, now: () => new Date('2026-12-02T15:00:00Z') });
    expect(second.fired).toBe(1);
    // Same address: a retry must not burn another one.
    expect(second.results[0].address).toBe(ADDRESSES[0]);
    expect(retry.sent[0].body).toContain(ADDRESSES[0]);
  });

  it('says why when there is no bill, and consumes no address', async () => {
    const db = memoryD1(); // notice booked, but no bill configured
    const { fetchImpl } = capturingFetch();
    await deliverNotice(db, { fetchImpl });
    const run = capturingFetch();
    const out = await runDueChecks(ENV, { db, rate: RATE, fetchImpl: run.fetchImpl, now: () => new Date('2026-12-01T15:00:00Z') });
    expect(out.results[0].quoteStatus).toBe(QUOTE_STATUS.NO_BILL);
    expect(run.sent[0].headers.Click).toBeUndefined();
    expect(run.sent[0].body).toContain('NO payment request');
    expect(run.sent[0].headers.Title).toContain('NO REQUEST');
  });

  it('holds the check for retry on a rate outage, consuming no address', async () => {
    const db = await noticed();
    const run = capturingFetch();
    const out = await runDueChecks(ENV, {
      db,
      rate: { ok: false, error: 'http_503' },
      fetchImpl: run.fetchImpl,
      now: () => new Date('2026-12-01T15:00:00Z'),
    });
    expect(out.results[0].quoteStatus).toBe(QUOTE_STATUS.NO_RATE);
    const probe = await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: 'probe' });
    expect(probe.position).toBe(1);
  });

  it('warns when it spends the last address', async () => {
    const db = await noticed({ addresses: [ADDRESSES[0]] });
    const { sent, fetchImpl } = capturingFetch();
    await runDueChecks(ENV, { db, rate: RATE, fetchImpl, now: () => new Date('2026-12-01T15:00:00Z') });
    expect(sent[0].body).toContain('THAT WAS THE LAST ADDRESS');
  });

  it('fetches the rate once for a batch of due checks', async () => {
    const db = await noticed();
    seedBill(db, { id: 'sunrun-jane', routeId: 'sunrun', recipient: 'jane@gmail.com', addresses: ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'] });
    const { scheduleCheck } = await import('../src/store/checks.js');
    await scheduleCheck(db, {
      routeId: 'sunrun',
      recipientEmail: 'jane@gmail.com',
      billId: 'sunrun-jane',
      cents: 10000,
      scheduledDate: '2026-12-01',
    });

    let rateCalls = 0;
    const sent = [];
    const out = await runDueChecks(ENV, {
      db,
      now: () => new Date('2026-12-01T15:00:00Z'),
      fetchImpl: async (url, init) => {
        if (url.includes('coinbase')) {
          rateCalls += 1;
          return { ok: true, status: 200, json: async () => ({ data: { amount: '90000' } }) };
        }
        sent.push({ url, init });
        return { ok: true, status: 200 };
      },
    });
    expect(out.fired).toBe(2);
    expect(sent).toHaveLength(2);
    expect(rateCalls).toBe(1);
  });

  it('reports a missing D1 binding rather than throwing', async () => {
    const out = await runDueChecks(ENV, { db: null, now: () => new Date('2026-12-01T15:00:00Z') });
    expect(out).toMatchObject({ ok: false, reason: 'no_d1_binding', fired: 0 });
  });
});

describeSql('runDueChecks hands callers what it published', () => {
  it('returns the full quote, check row and route, not just a summary', async () => {
    // scripts/replay.mjs re-renders the published notification from these.
    // Rebuilding a partial quote instead crashes paymentRequestLines, which
    // assumes a complete one.
    const db = sunrunDb();
    const first = capturingFetch();
    await deliverNotice(db, { fetchImpl: first.fetchImpl });
    const { fetchImpl } = capturingFetch();
    const run = await runDueChecks(ENV, {
      db,
      rate: RATE,
      fetchImpl,
      now: () => new Date('2026-12-01T15:00:00Z'),
    });

    const [r] = run.results;
    expect(r.quote).toMatchObject({ status: QUOTE_STATUS.OK, sats: 281303 });
    expect(r.quote.rate.usdPerBtc).toBe(90000);
    expect(r.quote.policy.spreadBps).toBe(200);
    expect(r.quote.uri).toContain('bitcoin:');
    expect(r.check).toMatchObject({ scheduled_date: '2026-12-01', due_on: '2026-12-01' });
    expect(r.route.id).toBe('sunrun');

    // And it re-renders without throwing.
    const { buildDueCheckNotification } = await import('../src/notify/ntfy.js');
    const note = buildDueCheckNotification({ check: r.check, quote: r.quote, route: r.route, env: ENV });
    expect(note.body).toContain('281,303 sats');
    expect(note.click).toBeNull();
    expect(note.actions).toContain('view, Pay invoice, bluewallet:bitcoin:');
  });
});
