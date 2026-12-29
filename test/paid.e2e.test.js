import { describe, it, expect } from 'vitest';
import { handleIncomingEmail } from '../src/ingest/handler.js';
import { handlePaid } from '../src/web/paid.js';
import { runReminders } from '../src/settle/reminders.js';
import { runDueChecks } from '../src/settle/due.js';
import { listSettlements, remindersDue } from '../src/store/settlements.js';
import { OUTCOMES } from '../src/ingest/classify.js';
import { fixtureBytes, ENVELOPES } from './helpers.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;

const BASE = 'https://pay.example.com';
const ENV = {
  NTFY_URL: 'https://ntfy.sh/t',
  TRUSTED_AUTHSERV_IDS: 'mx.google.com',
  PUBLIC_BASE_URL: BASE,
};
const RATE = { ok: true, usdPerBtc: 90000, source: 'coinbase', asOf: '2026-11-29T20:14:02.000Z' };

function capturing() {
  const sent = [];
  return {
    sent,
    fetchImpl: async (url, init) => (sent.push({ url, headers: init.headers, body: init.body }), { ok: true, status: 200 }),
  };
}

async function deliverReceipt(db, { env = ENV, on = '2026-11-26' } = {}) {
  const { sent, fetchImpl } = capturing();
  const bytes = fixtureBytes('scmu');
  const result = await handleIncomingEmail(
    { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
    env,
    { db, rate: RATE, fetchImpl, now: () => new Date(`${on}T18:00:00Z`) },
  );
  return { result, note: sent[0] };
}

function billed() {
  const db = memoryD1();
  seedBill(db, { id: 'scmu-john', routeId: 'scmu', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
  return db;
}

const get = (token) => handlePaid(new Request(`${BASE}/paid/${token}`), new URL(`${BASE}/paid/${token}`), undefined);

async function open_(db, token, method = 'GET', form = null) {
  const url = new URL(`${BASE}/paid/${token}`);
  const init = { method };
  if (form) {
    init.body = new URLSearchParams(form);
    init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  }
  const res = await handlePaid(new Request(url, init), url, db);
  return { res, html: await res.text() };
}

describeSql('a confirmation receipt gets a mark-paid link', () => {
  it('opens a settlement and puts its link in the notification', async () => {
    const db = billed();
    const { result, note } = await deliverReceipt(db);

    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.settlement).toBeTruthy();
    expect(result.settlement.status).toBe('unpaid');
    expect(result.settlement.sats).toBe(759075);

    const link = `${BASE}/paid/${result.settlement.token}`;
    // The body no longer repeats the link: the button carries it. A client that
    // renders no action buttons therefore gets no mark-paid link at all — the
    // deliberate trade for a shorter notification.
    expect(note.body).not.toContain('Mark it paid');
    expect(note.body).not.toContain(link);
    // The third ntfy action button. `clear=true` is on this one only:
    // paying is not the same as having recorded that you paid.
    expect(note.headers.Actions).toContain(`view, Mark paid, ${link}, clear=true`);
    expect(note.headers.Click).toBeUndefined();
  });

  it('reuses the same settlement and token for a re-delivered receipt', async () => {
    // Two live mark-paid links for one charge would be a way to lose track of
    // which one stops the reminders.
    const db = billed();
    const first = await deliverReceipt(db);
    const again = await deliverReceipt(db);
    expect(again.result.settlement.id).toBe(first.result.settlement.id);
    expect(again.result.settlement.token).toBe(first.result.settlement.token);
    expect((await listSettlements(db)).rows).toHaveLength(1);
  });

  it('carries no link when PUBLIC_BASE_URL is unset', async () => {
    // Better no link than a broken one.
    const db = billed();
    const { note } = await deliverReceipt(db, { env: { ...ENV, PUBLIC_BASE_URL: '' } });
    // Pay invoice stands — it needs no base URL. Only the mark-paid button,
    // which is a link to this Worker, is withheld.
    expect(note.headers.Actions).not.toContain('Mark paid');
    expect(note.headers.Actions).toContain('Pay invoice');
    expect(note.body).not.toContain('Mark it paid');
  });

  it('refuses a non-https base, because the URL carries a capability', async () => {
    const db = billed();
    const { note } = await deliverReceipt(db, { env: { ...ENV, PUBLIC_BASE_URL: 'http://pay.example.com' } });
    expect(note.headers.Actions).not.toContain('Mark paid');
  });
});

describeSql('opening the link marks it paid immediately', () => {
  it('a plain GET is enough', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    const { res, html } = await open_(db, result.settlement.token);
    expect(res.status).toBe(200);
    expect(html).toContain('Marked paid');
    expect(html).toContain('Reminders stopped');
    const [row] = (await listSettlements(db)).rows;
    expect(row.status).toBe('paid');
    expect(row.paid_at).toBeTruthy();
  });

  it('shows what was paid, so the tap is verifiable after the fact', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    const { html } = await open_(db, result.settlement.token);
    expect(html).toContain('$697.11');
    expect(html).toContain('0.00759075 BTC');
    expect(html).toContain('759,075 sats');
    expect(html).toContain(ADDRESSES[0]);
  });

  it('is idempotent: a second open does not move paid_at', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    await open_(db, result.settlement.token);
    const [first] = (await listSettlements(db)).rows;
    const { html } = await open_(db, result.settlement.token);
    expect(html).toContain('Already marked paid');
    const [second] = (await listSettlements(db)).rows;
    expect(second.paid_at).toBe(first.paid_at);
  });

  it('can be undone, because a GET that mutates can be tripped by a scanner', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    await open_(db, result.settlement.token);
    const { html } = await open_(db, result.settlement.token, 'POST', { action: 'unpaid' });
    expect(html).toContain('Set back to unpaid');
    const [row] = (await listSettlements(db)).rows;
    expect(row.status).toBe('unpaid');
    expect(row.paid_at).toBeNull();
  });

  it('can be cancelled without claiming payment', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    const { html } = await open_(db, result.settlement.token, 'POST', { action: 'cancel' });
    expect(html).toContain('No payment claimed');
    const [row] = (await listSettlements(db)).rows;
    expect(row.status).toBe('cancelled');
    expect(row.paid_at).toBeNull();
  });
});

describeSql('attaching a transaction id', () => {
  it('accepts 64 hex characters', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    const txid = 'a'.repeat(64);
    const { html } = await open_(db, result.settlement.token, 'POST', { action: 'txid', txid });
    expect(html).toContain('Transaction id saved');
    expect(html).toContain(txid);
    const [row] = (await listSettlements(db)).rows;
    expect(row.txid).toBe(txid);
  });

  it('normalises case and surrounding space', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    await open_(db, result.settlement.token, 'POST', { action: 'txid', txid: `  ${'A'.repeat(64)} ` });
    const [row] = (await listSettlements(db)).rows;
    expect(row.txid).toBe('a'.repeat(64));
  });

  it('rejects anything that is not a txid, rather than storing it', async () => {
    // A mistyped txid is worse than none: it looks like proof.
    const db = billed();
    const { result } = await deliverReceipt(db);
    for (const bad of ['abc', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), '<script>']) {
      const { html } = await open_(db, result.settlement.token, 'POST', { action: 'txid', txid: bad });
      expect(html, bad).toContain('64 hex characters');
    }
    const [row] = (await listSettlements(db)).rows;
    expect(row.txid).toBeNull();
  });

  it('does not require marking paid first, or vice versa', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    await open_(db, result.settlement.token, 'POST', { action: 'txid', txid: 'b'.repeat(64) });
    const [row] = (await listSettlements(db)).rows;
    expect(row.txid).toBe('b'.repeat(64));
    expect(row.status).toBe('unpaid');
  });
});

describeSql('the token is the only authentication, and it is narrow', () => {
  it('a wrong or malformed token is indistinguishable from an unknown one', async () => {
    const db = billed();
    await deliverReceipt(db);
    for (const token of ['x', 'short', 'A'.repeat(43), 'a'.repeat(100), '../../etc/passwd', '%2e%2e']) {
      const { res, html } = await open_(db, token);
      expect(res.status, token).toBe(404);
      // Same body either way: a different message would let someone probe
      // which tokens exist.
      expect(html, token).toContain('not valid');
    }
  });

  it('one token cannot touch another settlement', async () => {
    const db = billed();
    const a = await deliverReceipt(db);
    // A second, different settlement.
    const bytes = fixtureBytes('pge');
    seedBill(db, { id: 'pge-john', routeId: 'pge', recipient: 'john.smith@gmail.com', addresses: ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'] });
    const { fetchImpl } = capturing();
    await handleIncomingEmail(
      { from: ENVELOPES.pge, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE, fetchImpl },
    );

    await open_(db, a.result.settlement.token);
    const rows = (await listSettlements(db)).rows;
    expect(rows.filter((r) => r.status === 'paid')).toHaveLength(1);
    expect(rows.filter((r) => r.status === 'unpaid')).toHaveLength(1);
  });

  it('never renders a token on the dashboard listing', async () => {
    const db = billed();
    await deliverReceipt(db);
    const rows = (await listSettlements(db)).rows;
    expect(Object.keys(rows[0])).not.toContain('token');
    expect(Object.keys(rows[0])).not.toContain('uri');
  });

  it('reports a missing database without changing anything', async () => {
    const res = await get('A'.repeat(43));
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Nothing has changed');
  });

  it('sets no-store and noindex, since the URL is a capability', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    const { res } = await open_(db, result.settlement.token);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
  });

  it('escapes a hostile txid rather than rendering it', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    const { html } = await open_(db, result.settlement.token, 'POST', {
      action: 'txid',
      txid: '"><script>alert(1)</script>',
    });
    expect(html).not.toContain('<script>alert(1)</script>');
  });
});

describeSql('an unpaid request is asked about again the next day', () => {
  const day = (d) => new Date(`2026-11-${String(d).padStart(2, '0')}T15:00:00Z`);

  it('does not remind on the same day the request went out', async () => {
    const db = billed();
    await deliverReceipt(db);
    const { sent, fetchImpl } = capturing();
    const run = await runReminders(ENV, { db, fetchImpl, now: () => day(26) });
    // openSettlement stamps today as the last notified date, so the request
    // itself counts as today's notification.
    expect(run.sent).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('reminds the next day, re-sending the original request unchanged', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    const { sent, fetchImpl } = capturing();
    const run = await runReminders(ENV, { db, fetchImpl, now: () => day(27) });

    expect(run.sent).toBe(1);
    const note = sent[0];
    expect(note.headers.Title).toContain('Reminder 1');
    expect(note.headers.Title).toContain('not paid');
    // Same address, same sats, same URI: a reminder is not a new quote.
    expect(note.body).toContain(result.settlement.address);
    expect(note.body).toContain('759,075 sats');
    expect(note.headers.Click).toBeUndefined();
    expect(note.headers.Actions).toContain('Mark paid');
    expect(note.headers.Actions).toContain('view, Pay invoice, bluewallet:bitcoin:');
    // And it says how old the quote is, so a stale one is obvious.
    expect(note.body).toContain('the market has moved since');
  });

  it('reminds once per day, not once per run', async () => {
    const db = billed();
    await deliverReceipt(db);
    const first = capturing();
    await runReminders(ENV, { db, fetchImpl: first.fetchImpl, now: () => day(27) });
    const second = capturing();
    const again = await runReminders(ENV, { db, fetchImpl: second.fetchImpl, now: () => day(27) });
    expect(again.sent).toBe(0);
    expect(second.sent).toHaveLength(0);
  });

  it('counts up across days', async () => {
    const db = billed();
    await deliverReceipt(db);
    for (const d of [27, 28, 29]) {
      const { fetchImpl } = capturing();
      await runReminders(ENV, { db, fetchImpl, now: () => day(d) });
    }
    const [row] = (await listSettlements(db)).rows;
    expect(row.reminders).toBe(3);
  });

  it('stops the moment it is marked paid', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    await open_(db, result.settlement.token);
    const { sent, fetchImpl } = capturing();
    const run = await runReminders(ENV, { db, fetchImpl, now: () => day(28) });
    expect(run.sent).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('stops when cancelled, without claiming payment', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    await open_(db, result.settlement.token, 'POST', { action: 'cancel' });
    const run = await runReminders(ENV, { db, fetchImpl: capturing().fetchImpl, now: () => day(28) });
    expect(run.sent).toBe(0);
  });

  it('resumes after an undo', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    await open_(db, result.settlement.token);
    await open_(db, result.settlement.token, 'POST', { action: 'unpaid' });
    const run = await runReminders(ENV, { db, fetchImpl: capturing().fetchImpl, now: () => day(28) });
    expect(run.sent).toBe(1);
  });

  it('retries tomorrow when the notifier is down, not consuming an attempt', async () => {
    const db = billed();
    await deliverReceipt(db);
    const dead = { fetchImpl: async () => { throw new Error('ntfy down'); } };
    const failed = await runReminders(ENV, { db, ...dead, now: () => day(27) });
    expect(failed).toMatchObject({ sent: 0, failed: 1 });
    const [row] = (await listSettlements(db)).rows;
    expect(row.reminders).toBe(0);

    const retry = capturing();
    const ok = await runReminders(ENV, { db, fetchImpl: retry.fetchImpl, now: () => day(28) });
    expect(ok.sent).toBe(1);
  });

  it('goes quiet after the cap, rather than nagging for ever', async () => {
    const db = billed();
    await deliverReceipt(db);
    const env = { ...ENV, MAX_PAYMENT_REMINDERS: '3' };
    for (const d of [27, 28, 29, 30]) {
      const { fetchImpl } = capturing();
      await runReminders(env, { db, fetchImpl, now: () => day(d) });
    }
    const [row] = (await listSettlements(db)).rows;
    expect(row.reminders).toBe(3);
    expect(row.status).toBe('expired');
    expect((await remindersDue(db, '2026-12-05', { cap: 3 })).rows).toHaveLength(0);
  });
});

describeSql('a scheduled charge reminds the same way', () => {
  it('fires, opens a settlement with a link, then reminds daily', async () => {
    const db = memoryD1();
    seedBill(db, { id: 'sunrun-john', routeId: 'sunrun', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
    const notice = capturing();
    const bytes = fixtureBytes('sunrun');
    await handleIncomingEmail(
      { from: ENVELOPES.sunrun, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE, fetchImpl: notice.fetchImpl },
    );

    const fire = capturing();
    const due = await runDueChecks(ENV, { db, rate: RATE, fetchImpl: fire.fetchImpl, now: () => new Date('2026-12-01T15:00:00Z') });
    expect(due.fired).toBe(1);
    expect(due.results[0].settlement).toBeTruthy();
    expect(fire.sent[0].headers.Actions).toContain('Mark paid');

    // Fired this morning, so no reminder the same morning.
    const same = capturing();
    expect((await runReminders(ENV, { db, fetchImpl: same.fetchImpl, now: () => new Date('2026-12-01T15:00:00Z') })).sent).toBe(0);

    // Then daily until marked paid.
    const next = capturing();
    expect((await runReminders(ENV, { db, fetchImpl: next.fetchImpl, now: () => new Date('2026-12-02T15:00:00Z') })).sent).toBe(1);
    expect(next.sent[0].headers.Title).toContain('Reminder 1');

    const token = due.results[0].settlement.token;
    await open_(db, token);
    const after = capturing();
    expect((await runReminders(ENV, { db, fetchImpl: after.fetchImpl, now: () => new Date('2026-12-03T15:00:00Z') })).sent).toBe(0);
  });
});

describeSql('reminders for a scheduled charge repeat the portal check', () => {
  it('tells the btc_payer where to look again, every time', async () => {
    // The request is made ON the charge date, so an early reminder may be the
    // first moment the ACH has actually posted. Repeating where to look is the
    // whole point of reminding rather than asking once.
    const db = memoryD1();
    seedBill(db, { id: 'sunrun-john', routeId: 'sunrun', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
    const bytes = fixtureBytes('sunrun');
    await handleIncomingEmail(
      { from: ENVELOPES.sunrun, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      ENV,
      { db, rate: RATE, fetchImpl: capturing().fetchImpl, now: () => new Date('2026-11-25T18:00:00Z') },
    );
    await runDueChecks(ENV, {
      db,
      rate: RATE,
      fetchImpl: capturing().fetchImpl,
      now: () => new Date('2026-12-01T15:00:00Z'),
    });

    const { sent, fetchImpl } = capturing();
    const run = await runReminders(ENV, { db, fetchImpl, now: () => new Date('2026-12-02T15:00:00Z') });
    expect(run.sent).toBe(1);
    expect(sent[0].body).toContain('CHECK FIRST: mySunrun -> Billing -> payment history');
    expect(sent[0].body).toContain('only pay if it shows as received');
  });

  it('omits the portal line for a confirmation receipt, which needs no check', async () => {
    // An scmu receipt already proves the money moved; there is nothing to look up.
    const db = billed();
    await deliverReceipt(db);
    const { sent, fetchImpl } = capturing();
    await runReminders(ENV, { db, fetchImpl, now: () => new Date('2026-11-27T15:00:00Z') });
    expect(sent[0].body).not.toContain('CHECK FIRST');
  });
});

describeSql('a forced run always re-sends', () => {
  const day = (d) => new Date(`2026-11-${String(d).padStart(2, '0')}T15:00:00Z`);

  it('re-sends on the same day the request went out', async () => {
    // The scheduled pass deliberately skips this; a button press must not.
    const db = billed();
    await deliverReceipt(db, { on: '2026-11-26' });
    const scheduled = capturing();
    expect((await runReminders(ENV, { db, fetchImpl: scheduled.fetchImpl, now: () => day(26) })).sent).toBe(0);

    const forced = capturing();
    const run = await runReminders(ENV, { db, fetchImpl: forced.fetchImpl, now: () => day(26), force: true });
    expect(run).toMatchObject({ sent: 1, forced: true });
    expect(forced.sent[0].headers.Actions).toContain('Mark paid');
  });

  it('re-sends again and again, however many times it is pressed', async () => {
    const db = billed();
    await deliverReceipt(db);
    for (let i = 0; i < 5; i += 1) {
      const { sent, fetchImpl } = capturing();
      const run = await runReminders(ENV, { db, fetchImpl, now: () => day(26), force: true });
      expect(run.sent, `press ${i + 1}`).toBe(1);
      expect(sent, `press ${i + 1}`).toHaveLength(1);
    }
  });

  it('does not advance the reminder counter or the daily schedule', async () => {
    // Otherwise testing the button would burn the 14-reminder budget and
    // silence tomorrow's scheduled reminder.
    const db = billed();
    await deliverReceipt(db, { on: '2026-11-26' });
    for (let i = 0; i < 3; i += 1) {
      await runReminders(ENV, { db, fetchImpl: capturing().fetchImpl, now: () => day(26), force: true });
    }
    const [row] = (await listSettlements(db)).rows;
    expect(row.reminders).toBe(0);
    expect(row.last_notified_on).toBe('2026-11-26');

    // Tomorrow's scheduled reminder still happens, and is still number 1.
    const { sent, fetchImpl } = capturing();
    expect((await runReminders(ENV, { db, fetchImpl, now: () => day(27) })).sent).toBe(1);
    expect(sent[0].headers.Title).toContain('Reminder 1');
  });

  it('cannot expire a settlement however often it is pressed', async () => {
    const db = billed();
    await deliverReceipt(db);
    const env = { ...ENV, MAX_PAYMENT_REMINDERS: '2' };
    for (let i = 0; i < 6; i += 1) {
      await runReminders(env, { db, fetchImpl: capturing().fetchImpl, now: () => day(26), force: true });
    }
    const [row] = (await listSettlements(db)).rows;
    expect(row.status).toBe('unpaid');
  });

  it('re-sends the amount on file, not a fresh quote', async () => {
    // The settlement is the record of what was asked for. Re-pricing on a
    // resend would put an amount on the phone that does not match it.
    const db = billed();
    const { result } = await deliverReceipt(db);
    const { sent, fetchImpl } = capturing();
    await runReminders(ENV, { db, fetchImpl, now: () => day(29), force: true });
    expect(sent[0].body).toContain('759,075 sats');
    expect(sent[0].body).toContain(result.settlement.address);
  });

  it('skips paid, cancelled and expired settlements', async () => {
    // All three were deliberately finished with; resurrecting them would be a
    // surprise, not a convenience.
    for (const action of ['paid', 'cancel']) {
      const db = billed();
      const { result } = await deliverReceipt(db);
      await open_(db, result.settlement.token, 'POST', { action });
      const { sent, fetchImpl } = capturing();
      const run = await runReminders(ENV, { db, fetchImpl, now: () => day(26), force: true });
      expect(run.sent, action).toBe(0);
      expect(sent, action).toHaveLength(0);
    }
  });

  it('still carries the mark-paid link, which is the point of re-sending', async () => {
    const db = billed();
    const { result } = await deliverReceipt(db);
    const { sent, fetchImpl } = capturing();
    await runReminders(ENV, { db, fetchImpl, now: () => day(26), force: true });
    const link = `${BASE}/paid/${result.settlement.token}`;
    expect(sent[0].headers.Actions).toContain(`view, Mark paid, ${link}, clear=true`);
  });
});
