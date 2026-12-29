import { describe, it, expect, vi } from 'vitest';
import { renderDashboard } from '../src/web/dashboard.js';
import { appendEvent, listEvents, diagnoseBinding } from '../src/store/events.js';
import worker from '../src/worker.js';

const ROW = {
  received_at: '2026-11-26T18:30:00.000Z',
  outcome: 'trigger',
  reason: null,
  route_id: 'scmu',
  parser_id: 'scmu',
  provider: 'City of Santa Cruz Municipal Utilities',
  header_from: 'scmu@utilities.santacruzca.gov',
  subject: 'Payment Email for Santa Cruz Municipal Utilities',
  total_cents: 69711,
  fee_cents: 0,
  notified: 1,
  notify_error: null,
};
const ENV = { TRUSTED_AUTHSERV_IDS: 'mx.cloudflare.net', NTFY_URL: 'https://ntfy.sh/x' };

describe('dashboard rendering', () => {
  it('shows the provider, the parser, the amount and that ntfy fired', () => {
    const html = renderDashboard({ rows: [ROW], env: ENV });
    expect(html).toContain('City of Santa Cruz Municipal Utilities');
    expect(html).toContain('parser: scmu');
    expect(html).toContain('$697.11');
    expect(html).toContain('>sent<');
    expect(html).toContain('trigger');
  });

  it('marks unmatched mail as such, and shows that it was notified', () => {
    // Unmatched mail notifies now, so `n/a` is gone: the ntfy column reports
    // what actually happened to it like any other row.
    const html = renderDashboard({
      rows: [{ ...ROW, outcome: 'ignored', reason: 'no_matching_route', route_id: null, provider: null, parser_id: null, total_cents: null, fee_cents: null, notified: 1 }],
      env: ENV,
    });
    expect(html).toContain('no match');
    expect(html).toContain('no_matching_route');
    expect(html).toContain('>sent<');
    expect(html).not.toContain('n/a');
  });

  it('calls an unexplained non-send a failure when a notifier IS configured', () => {
    // The pre-diagnostics rows look exactly like this: notified=0 with no
    // reason. With NTFY_URL set, every delivered message was supposed to
    // notify, so this is a failure and must not read as a deliberate choice.
    const html = renderDashboard({
      rows: [{ ...ROW, notified: 0, notify_error: null }],
      env: ENV,
    });
    expect(html).toContain('failed');
    expect(html).toContain('reason not recorded');
    expect(html).not.toContain('not sent');
  });

  it('calls it `not sent` only when no notifier is configured', () => {
    const html = renderDashboard({
      rows: [{ ...ROW, notified: 0, notify_error: null }],
      env: { ...ENV, NTFY_URL: '' },
    });
    expect(html).toContain('not sent');
    expect(html).not.toContain('reason not recorded');
  });

  it('surfaces a notify failure with its reason', () => {
    const html = renderDashboard({
      rows: [{ ...ROW, notified: 0, notify_error: 'ntfy down' }],
      env: ENV,
    });
    expect(html).toContain('failed');
    expect(html).toContain('ntfy down');
  });

  it('escapes hostile content from the email', () => {
    const html = renderDashboard({
      rows: [{ ...ROW, subject: '<script>alert(1)</script>', header_from: '"><img src=x>' }],
      env: ENV,
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<img src=x>');
  });

  it('warns when D1 is not configured', () => {
    const html = renderDashboard({ rows: [], dbOk: false, dbReason: 'no_d1_binding', env: ENV });
    expect(html).toContain('No event log');
    expect(html).toContain('no_d1_binding');
  });

  it('warns while the test route is on, and when no authserv-id is set', () => {
    const html = renderDashboard({ rows: [], env: { ENABLE_TEST_ROUTE: '1' } });
    expect(html).toContain('Test route is ON');
    expect(html).toContain('No trusted authserv-id');
  });

  it('offers no action — it is read-only', () => {
    const html = renderDashboard({ rows: [ROW], env: ENV });
    expect(html).not.toMatch(/<form|<button|method=["']post/i);
  });
});

describe('events store degrades gracefully', () => {
  it('no-ops without a D1 binding rather than throwing', async () => {
    expect(await appendEvent(null, { outcome: 'trigger' }, {})).toEqual({
      recorded: false,
      skipped: 'no_d1_binding',
    });
    expect(await listEvents(null)).toEqual({ ok: false, reason: 'no_d1_binding', rows: [] });
  });

  it('swallows a database error so the decision still stands', async () => {
    const db = { prepare: () => { throw new Error('db gone'); } };
    const out = await appendEvent(db, { outcome: 'trigger', facts: null }, {});
    expect(out.recorded).toBe(false);
    expect(out.error).toMatch(/db gone/);
  });

  it('writes the extracted facts and never the raw message', async () => {
    const bind = vi.fn().mockReturnValue({ run: vi.fn().mockResolvedValue({}) });
    const db = { prepare: vi.fn().mockReturnValue({ bind }) };
    await appendEvent(
      db,
      {
        outcome: 'trigger',
        routeId: 'scmu',
        dedupeKey: 'scmu:1:2026-10-27:69711',
        facts: { total_charged_cents: 69711, fee_cents: 0, confirmation_id: '200734285107', payment_date: '2026-10-27' },
        source: { headerFrom: 'scmu@utilities.santacruzca.gov', subject: 'Payment Email' },
        dkim: { verified: true, authservId: 'mx.cloudflare.net', passedDomains: ['mailgun.org'] },
        notification: { notified: true },
        archived: true,
      },
      {},
    );
    const args = bind.mock.calls[0];
    expect(args).toContain(69711);
    expect(args).toContain('scmu');
    expect(args).toContain('City of Santa Cruz Municipal Utilities');
    // No column carries message bodies.
    expect(db.prepare.mock.calls[0][0]).not.toMatch(/raw|body/i);
  });
});

describe('fetch surface', () => {
  const req = (path, headers = {}) => new Request(`https://app.example.com${path}`, { headers });

  it('serves the dashboard when Access is not required', async () => {
    const res = await worker.fetch(req('/'), ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/text\/html/);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('refuses requests lacking an Access JWT when REQUIRE_ACCESS is on', async () => {
    const res = await worker.fetch(req('/'), { ...ENV, REQUIRE_ACCESS: '1' });
    expect(res.status).toBe(403);
  });

  it('allows them through once the Access header is present', async () => {
    const res = await worker.fetch(
      req('/', { 'Cf-Access-Jwt-Assertion': 'stub.jwt.value' }),
      { ...ENV, REQUIRE_ACCESS: '1' },
    );
    expect(res.status).toBe(200);
  });

  it('404s unknown paths instead of surfacing a 500', async () => {
    expect((await worker.fetch(req('/nope'), ENV)).status).toBe(404);
  });
});

describe('D1 binding diagnosis', () => {
  const fakeDb = { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) };

  it('accepts the correctly named binding', () => {
    expect(diagnoseBinding({ DB: fakeDb })).toEqual({ ok: true, name: 'DB' });
  });

  it('names a mis-named binding instead of reporting a generic failure', () => {
    // The symptom of this mistake is an empty dashboard, which gives no clue.
    const d = diagnoseBinding({ pay_for_a_friend: fakeDb });
    expect(d.ok).toBe(false);
    expect(d.misnamed).toBe('pay_for_a_friend');
    expect(d.reason).toBe('d1_binding_misnamed:pay_for_a_friend');
  });

  it('does not silently fall back to the mis-named binding', () => {
    // Implicit resolution would hide a config error that should be fixed.
    expect(diagnoseBinding({ pay_for_a_friend: fakeDb }).ok).toBe(false);
  });

  it('reports a plain absence when there is no database at all', () => {
    expect(diagnoseBinding({ NTFY_URL: 'https://x' })).toEqual({
      ok: false,
      reason: 'no_d1_binding',
    });
  });

  it('renders an actionable banner for the mis-named case', () => {
    const html = renderDashboard({
      rows: [],
      dbOk: false,
      dbReason: 'd1_binding_misnamed:pay_for_a_friend',
      env: { TRUSTED_AUTHSERV_IDS: 'mx.cloudflare.net' },
    });
    expect(html).toContain('D1 binding is mis-named');
    expect(html).toContain('pay_for_a_friend');
    // A bare double quote is valid in element content; only attribute values
    // need escaping, so the banner contains it verbatim.
    expect(html).toContain('binding = "DB"');
  });

  it('serves the dashboard with a warning rather than erroring', async () => {
    const res = await worker.fetch(new Request('https://app.example.com/'), {
      pay_for_a_friend: fakeDb,
      TRUSTED_AUTHSERV_IDS: 'mx.cloudflare.net',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('D1 binding is mis-named');
  });
});

describe('dashboard: bitcoin settlement', () => {
  const okRow = {
    received_at: '2026-11-29T20:14:02Z',
    outcome: 'trigger',
    route_id: 'scmu',
    provider: 'City of Santa Cruz Municipal Utilities',
    total_cents: 69711,
    quote_status: 'ok',
    sats: 759075,
    bill_id: 'scmu-john',
    rate_usd: 90000,
    rate_source: 'coinbase',
    btc_address: 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3',
    address_position: 3,
    addresses_remaining: 5,
  };

  it('says a payment was requested, with the sats and the bill', () => {
    const html = renderDashboard({ rows: [okRow], env: {} });
    expect(html).toContain('payment requested');
    expect(html).toContain('759,075 sats');
    expect(html).toContain('scmu-john');
    // Address and rate belong to the bill's own btc settlements table, not
    // repeated against every email.
    expect(html).not.toContain('@ $90000 coinbase');
    expect(html).not.toContain('bc1qrp33g0');
  });

  it('says a fiat payment was scheduled, and for when', () => {
    const html = renderDashboard({
      rows: [{ ...okRow, outcome: 'expectation', quote_status: 'not_a_trigger', sats: null, scheduled_date: '2026-12-01' }],
      env: {},
    });
    expect(html).toContain('fiat payment scheduled');
    expect(html).toContain('for 2026-12-01');
  });

  it('says a confirmation link was sent for a verification', () => {
    const html = renderDashboard({
      rows: [{ ...okRow, outcome: 'action_required', quote_status: 'not_a_trigger', bill_id: null, route_id: 'gmail-forwarding' }],
      env: {},
    });
    expect(html).toContain('confirmation link sent');
    // A verification is not about money and has no bill by design, so saying
    // "no bill configured" there would be noise.
    expect(html).not.toContain('no bill configured');
  });

  it('says nothing happened for a held receipt', () => {
    const html = renderDashboard({
      rows: [{ ...okRow, outcome: 'held', quote_status: 'not_a_trigger', sats: null }],
      env: {},
    });
    expect(html).toContain('nothing — held');
  });

  it('flags a matched biller with no configured bill', () => {
    // Nothing can settle until one exists, and that is invisible otherwise.
    const html = renderDashboard({
      rows: [{ ...okRow, bill_id: null, quote_status: 'no_bill_for_recipient', sats: null }],
      env: {},
    });
    expect(html).toContain('no bill configured');
  });

  it('leaves unmatched mail blank rather than inventing a result', () => {
    const html = renderDashboard({
      rows: [{ received_at: '2026-11-30T00:00:00Z', outcome: 'ignored', reason: 'no_matching_route', header_from: 'x@y.z' }],
      env: {},
    });
    expect(html).not.toContain('no bill configured');
    expect(html).not.toContain('payment requested');
  });

  it('names the refusal when there was no payment request', () => {
    const html = renderDashboard({
      rows: [{ ...okRow, quote_status: 'address_list_exhausted', sats: null, btc_address: null }],
      env: {},
    });
    expect(html).toContain('address_list_exhausted');
    expect(html).toContain('>none<');
  });

  it('shows no sats for mail that was never quoted', () => {
    const html = renderDashboard({ rows: [{ ...okRow, quote_status: null }], env: {} });
    expect(html).not.toContain('759,075');
  });

  it('warns loudly when a bill has run out of addresses', () => {
    const html = renderDashboard({
      rows: [],
      bills: [{ id: 'scmu-john', route_id: 'scmu', recipient_email: 'a@b.com', proxy_payer: 'Alice', btc_payer: 'John', active: 1, total: 3, remaining: 0 }],
      env: {},
    });
    expect(html).toContain('Out of bitcoin addresses');
    expect(html).toContain('scmu-john');
    expect(html).toContain('--append');
  });

  it('warns while there is still time to act', () => {
    const html = renderDashboard({
      rows: [],
      bills: [{ id: 'scmu-john', route_id: 'scmu', recipient_email: 'a@b.com', proxy_payer: 'Alice', btc_payer: 'John', active: 1, total: 10, remaining: 2 }],
      env: {},
    });
    expect(html).toContain('Running low on addresses');
  });

  it('says plainly when no bill is configured', () => {
    const html = renderDashboard({ rows: [], bills: [], env: {} });
    expect(html).toContain('No bills configured');
  });

  it('never renders an unused address', () => {
    // The page is read-only and nobody decides a destination from it, so the
    // unspent list has no business being on it.
    const html = renderDashboard({
      rows: [],
      bills: [{ id: 'scmu-john', route_id: 'scmu', recipient_email: 'a@b.com', proxy_payer: 'Alice', btc_payer: 'John', active: 1, total: 3, remaining: 3 }],
      env: {},
    });
    expect(html).not.toContain('bc1');
  });

  it('escapes a bill id, like every other value', () => {
    const html = renderDashboard({
      rows: [],
      bills: [{ id: '<script>x</script>', route_id: 'scmu', recipient_email: 'a@b.com', proxy_payer: 'A', btc_payer: 'B', active: 1, total: 1, remaining: 0 }],
      env: {},
    });
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('dashboard: deferred settlements', () => {
  const check = {
    id: 1,
    route_id: 'sunrun',
    bill_id: 'sunrun-john',
    recipient_email: 'john.smith@gmail.com',
    cents: 25834,
    scheduled_date: '2026-12-01',
    due_on: '2026-12-02',
    status: 'pending',
    attempts: 0,
    last_error: null,
  };

  it('shows a waiting check under its bill, with the expected date', () => {
    const bills = [{ id: 'sunrun-john', route_id: 'sunrun', recipient_email: 'a@b.com', proxy_payer: 'Alice', btc_payer: 'John', active: 1, total: 3, remaining: 3 }];
    const html = renderDashboard({ rows: [], bills, checks: [{ ...check, due_on: '2026-12-01' }], env: {} });
    expect(html).toContain('scheduled fiat payments');
    expect(html).toContain('Expected date');
    expect(html).toContain('waiting');
    expect(html).toContain('2026-12-01');
    expect(html).toContain('$258.34');
    expect(html).toContain('scheduled fiat');
    // due_on equals the stated date now, so there is nothing extra to say.
    expect(html).not.toContain('asked 2026-12-01');
  });

  it('notes a due date that differs from the stated one', () => {
    // Only legacy rows, booked before same-day firing became the rule.
    const bills = [{ id: 'sunrun-john', route_id: 'sunrun', recipient_email: 'a@b.com', proxy_payer: 'Alice', btc_payer: 'John', active: 1, total: 3, remaining: 3 }];
    const html = renderDashboard({ rows: [], bills, checks: [check], env: {} });
    expect(html).toContain('asked 2026-12-02');
  });

  it('still shows payments when no bill is configured', () => {
    // An early return here used to drop them from the page entirely.
    const html = renderDashboard({ rows: [], bills: [], checks: [check], env: {} });
    expect(html).toContain('not matched to a configured bill');
    expect(html).toContain('$258.34');
  });

  it('banners an abandoned check, because that charge will never settle', () => {
    const html = renderDashboard({
      rows: [],
      checks: [{ ...check, status: 'abandoned', attempts: 10, last_error: 'no_bill_for_recipient' }],
      env: {},
    });
    expect(html).toContain('gave up');
    expect(html).toContain('no_bill_for_recipient');
    expect(html).toContain('10 attempts');
  });

  it('omits the section entirely when nothing is deferred', () => {
    const html = renderDashboard({ rows: [], checks: [], env: {} });
    expect(html).not.toContain('Deferred settlements');
    expect(html).toContain('none waiting');
  });

  it('escapes a last_error, like every other value', () => {
    const html = renderDashboard({
      rows: [],
      checks: [{ ...check, status: 'abandoned', last_error: '<script>x</script>' }],
      env: {},
    });
    expect(html).not.toContain('<script>x</script>');
  });
});


describe('dashboard: one page, in order', () => {
  const bill = { id: 'scmu-john', route_id: 'scmu', recipient_email: 'a@b.com', proxy_payer: 'Alice', btc_payer: 'John', active: 1, total: 3, remaining: 2 };
  const settlement = { id: 1, source: 'receipt', route_id: 'scmu', bill_id: 'scmu-john', cents: 69711, sats: 759075, address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', address_position: 1, status: 'unpaid', reminders: 0, created_at: '2026-11-30T00:00:00Z' };

  const html = () => renderDashboard({
    rows: [{ received_at: '2026-11-30T00:00:00Z', outcome: 'trigger', route_id: 'scmu', header_from: 'x@y.z' }],
    bills: [bill],
    checks: [],
    settlements: [settlement],
    env: { TRUSTED_AUTHSERV_IDS: 'mx.cloudflare.net' },
  });

  it('is titled "pay for a friend", with no subtitle', () => {
    const h = html();
    expect(h).toContain('<h1>pay for a friend</h1>');
    expect(h).toContain('<title>pay for a friend</title>');
    expect(h).not.toContain('pay-for-a-friend');
  });

  it('orders the sections: bills, emails, settings', () => {
    const h = html();
    const order = ['configured bills', 'emails received', 'settings'].map((t) => h.indexOf(t));
    expect(order[0]).toBeGreaterThan(-1);
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
  });

  it('puts settings last, after the email log', () => {
    const h = html();
    expect(h.indexOf('class="cfgs"')).toBeGreaterThan(h.indexOf('emails received'));
  });

  it('inlines a settlement inside its own bill card, not a global table', () => {
    const h = html();
    const card = h.slice(h.indexOf('configured bills'), h.indexOf('emails received'));
    expect(card).toContain('scmu-john');
    expect(card).toContain('btc settlements');
    expect(card).toContain('759,075 sats');
  });

  it('keeps the bill header to the id and the address runway', () => {
    const h = html();
    expect(h).toContain('scmu-john');
    expect(h).toContain('addresses left');
    // Route, recipient and the fiat/btc split are not repeated: the id encodes
    // them, and they live in the bills table.
    expect(h).not.toContain('pays fiat');
    expect(h).not.toContain('a@b.com');
  });

  it('leads the btc settlements table with State, like the stage above it', () => {
    const h = html();
    const head = h.slice(h.indexOf('btc settlements'));
    expect(head.indexOf('<th>State</th>')).toBeLessThan(head.indexOf('<th>Requested</th>'));
  });

  it('shows no tally above the email log', () => {
    expect(html()).not.toContain('messages shown');
  });

  it('drops the footer', () => {
    expect(html()).not.toContain('Holds no funds');
    expect(html()).not.toContain('<footer');
  });

  it('shows no payment request for mail that was never eligible', () => {
    // `not_a_trigger` is not a failure, and "none" read as though it were.
    const h = renderDashboard({
      rows: [{ received_at: '2026-11-30T00:00:00Z', outcome: 'expectation', quote_status: 'not_a_trigger' }],
      env: {},
    });
    expect(h).not.toContain('not_a_trigger');
  });

  it('still reports a genuine refusal', () => {
    const h = renderDashboard({
      rows: [{ received_at: '2026-11-30T00:00:00Z', outcome: 'trigger', quote_status: 'address_list_exhausted' }],
      env: {},
    });
    expect(h).toContain('address_list_exhausted');
  });
});


describe('dashboard: a paid settlement closes its scheduled payment', () => {
  const bill = { id: 'sunrun-john', route_id: 'sunrun', recipient_email: 'a@b.com', proxy_payer: 'Alice', btc_payer: 'John', active: 1, total: 6, remaining: 5 };
  const check = { id: 7, route_id: 'sunrun', bill_id: 'sunrun-john', cents: 25834, scheduled_date: '2026-12-01', due_on: '2026-12-01', status: 'fired', attempts: 1, last_error: null };
  const settlement = (status) => ({
    id: 1, settle_key: 'check:7', source: 'scheduled_check', route_id: 'sunrun', bill_id: 'sunrun-john',
    cents: 25834, sats: 424911, address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    address_position: 1, status, reminders: 0, created_at: '2026-12-01T17:00:00Z',
  });

  /** The scheduled-fiat-payments block only. */
  const stage = (settlements) => {
    const h = renderDashboard({ rows: [], bills: [bill], checks: [check], settlements, env: {} });
    return h.slice(h.indexOf('scheduled fiat payments'), h.indexOf('btc settlements'));
  };

  it('shows the fiat stage as paid once its settlement is paid', () => {
    // Otherwise the first stage reads as unfinished for ever, even though the
    // whole bill instance is done.
    expect(stage([settlement('paid')])).toContain('paid');
    expect(stage([settlement('paid')])).not.toContain('requested');
  });

  it('leaves it as requested while the settlement is unpaid', () => {
    expect(stage([settlement('unpaid')])).toContain('requested');
  });

  it('carries cancelled and expired through too', () => {
    // Both are terminal; showing `requested` would be stale in the same way.
    expect(stage([settlement('cancelled')])).toContain('cancelled');
    expect(stage([settlement('expired')])).toContain('expired');
  });

  it('matches on settle_key, not merely on the same bill', () => {
    // A settlement for a DIFFERENT check of the same bill must not close this
    // one — a bill has one of these per month.
    const other = { ...settlement('paid'), settle_key: 'check:99' };
    expect(stage([other])).toContain('requested');
  });

  it('ignores a receipt-sourced settlement, which has no fiat stage', () => {
    const receipt = { ...settlement('paid'), settle_key: 'scmu:1:2026-10-27:69711', source: 'receipt' };
    expect(stage([receipt])).toContain('requested');
  });
});

describe('dashboard: a Lightning bill', () => {
  const lnBill = { id: 'sunrun-paulo', route_id: 'sunrun', recipient_email: 'v@x.com', proxy_payer: 'Paulo', btc_payer: 'V', active: 1, total: 0, remaining: 0, ln_address: 'paulo@walletofsatoshi.com' };
  const onchainBill = { id: 'scmu-john', route_id: 'scmu', recipient_email: 'j@x.com', proxy_payer: 'Alice', btc_payer: 'John', active: 1, total: 6, remaining: 0 };

  it('shows the Lightning Address instead of an address runway', () => {
    const html = renderDashboard({ rows: [], bills: [lnBill], env: {} });
    expect(html).toContain('paulo@walletofsatoshi.com');
    expect(html).toContain('Lightning');
    expect(html).not.toContain('addresses left');
  });

  it('is never warned about running out of addresses', () => {
    // `remaining: 0` is a Lightning bill's normal state, not a problem.
    const html = renderDashboard({ rows: [], bills: [lnBill], env: {} });
    expect(html).not.toContain('Out of bitcoin addresses');
    expect(html).not.toContain('Running low');
  });

  it('still warns about an on-chain bill that has run out', () => {
    const html = renderDashboard({ rows: [], bills: [lnBill, onchainBill], env: {} });
    expect(html).toContain('Out of bitcoin addresses');
    expect(html).toContain('scmu-john');
    expect(html).not.toContain('<code>sunrun-paulo</code></div>');
  });

  it('shows a Lightning settlement destination in full', () => {
    // An address is 42 characters of noise worth truncating; a Lightning
    // Address is readable and is the whole point of recognising the row.
    const html = renderDashboard({
      rows: [],
      bills: [lnBill],
      settlements: [{ id: 1, settle_key: 'check:1', source: 'scheduled_check', route_id: 'sunrun', bill_id: 'sunrun-paulo', cents: 25834, sats: 424911, address: 'paulo@walletofsatoshi.com', address_position: null, rail: 'lightning', status: 'unpaid', reminders: 0, created_at: '2026-12-01T17:00:00Z' }],
      env: {},
    });
    expect(html).toContain('paulo@walletofsatoshi.com');
    expect(html).toContain('>LN<');
    expect(html).not.toContain('…');
  });
});

describe('dashboard: a failed notification is legible', () => {
  it('shows the reason inline, not only on hover', () => {
    // A bland "no" is what let a real delivery failure pass for a config choice.
    const html = renderDashboard({
      rows: [{
        received_at: '2026-12-18T09:32:44Z',
        outcome: 'trigger',
        notified: 0,
        notify_error: 'http_429: {"code":42901,"error":"limit reached: daily message quota reached"}',
      }],
      env: {},
    });
    expect(html).toContain('failed');
    expect(html).toContain('http_429');
    expect(html).not.toContain('>not sent<');
  });

  it('distinguishes "switched off" from "failed"', () => {
    const html = renderDashboard({
      rows: [{ received_at: '2026-12-18T09:32:44Z', outcome: 'trigger', notified: 0, notify_error: null }],
      env: {},
    });
    expect(html).toContain('not sent');
    expect(html).not.toContain('failed');
  });
});
