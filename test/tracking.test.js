import { describe, it, expect } from 'vitest';
import { handleIncomingEmail, MAX_RAW_BYTES } from '../src/ingest/handler.js';
import { appendEvent, listEvents } from '../src/store/events.js';
import { renderDashboard } from '../src/web/dashboard.js';
import { OUTCOMES } from '../src/ingest/classify.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';
import { fixtureBytes, ENVELOPES } from './helpers.js';

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;
const ENV = { TRUSTED_AUTHSERV_IDS: 'mx.cloudflare.net' };

function eml(lines) {
  return new TextEncoder().encode(lines.join('\r\n'));
}

const STRANGER = eml([
  'Delivered-To: bills@payforfriend.com',
  'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=randomsender.com',
  'From: Someone <hello@randomsender.com>',
  'To: bills@payforfriend.com',
  'Message-ID: <abc123@randomsender.com>',
  'Subject: Totally unrelated newsletter',
  'Content-Type: text/plain',
  '',
  'Hello there.',
  '',
]);

/** Run one message and return both the result and the persisted row. */
async function deliver(raw, { env = ENV, message = {}, db = memoryD1() } = {}) {
  const result = await handleIncomingEmail(
    {
      from: 'bounce@randomsender.com',
      to: 'bills@payforfriend.com',
      raw,
      rawSize: raw?.length ?? 0,
      forward: async () => {},
      ...message,
    },
    env,
    { db, events: { append: (r) => appendEvent(db, r, env) } },
  );
  const { rows } = await listEvents(db);
  return { result, row: rows[0], db };
}

describeSql('every delivered message lands in the log', () => {
  it('records an email that matches no biller, with enough to diagnose it', async () => {
    const { result, row } = await deliver(STRANGER);
    expect(result.outcome).toBe(OUTCOMES.IGNORED);
    expect(row).toMatchObject({
      outcome: 'ignored',
      reason: 'no_matching_route',
      header_from: 'hello@randomsender.com',
      // The four fields that make an unmatched message answerable: who sent it
      // at the envelope level, where it was delivered, how to find it in the
      // archive inbox, and how big it was.
      envelope_from: 'bounce@randomsender.com',
      envelope_to: 'bills@payforfriend.com',
      message_id: 'abc123@randomsender.com',
      subject: 'Totally unrelated newsletter',
    });
    expect(row.size_bytes).toBe(STRANGER.length);
    expect(JSON.parse(row.recipients)).toContain('bills@payforfriend.com');
  });

  it('records the recipient, which is what bill matching keys on', async () => {
    // "No bill matched" is unanswerable without knowing which address the
    // biller actually wrote to.
    const raw = eml([
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=utilities.santacruzca.gov',
      'From: scmu@utilities.santacruzca.gov',
      'To: someone.else@gmail.com',
      'Cc: spouse@example.com',
      'Subject: receipt',
      'Content-Type: text/plain',
      '',
      'nothing parseable',
      '',
    ]);
    const { row } = await deliver(raw);
    const recipients = JSON.parse(row.recipients);
    expect(recipients).toContain('someone.else@gmail.com');
    expect(recipients).toContain('spouse@example.com');
    expect(row.route_id).toBe('scmu');
  });

  it('records a message whose bytes do not parse at all', async () => {
    const { result, row } = await deliver(new TextEncoder().encode('not an email'));
    expect(row.outcome).toBeTruthy();
    expect(row.reason).toBeTruthy();
    // No headers were readable, but the envelope still is.
    expect(row.envelope_from).toBe('bounce@randomsender.com');
    expect(row.envelope_to).toBe('bills@payforfriend.com');
    expect(result.event.recorded).toBe(true);
  });

  it('records an oversized message without claiming a From it never read', async () => {
    const { result, row } = await deliver(new Uint8Array(0), {
      message: { rawSize: MAX_RAW_BYTES + 1 },
    });
    expect(result.reason).toBe('raw_too_large');
    expect(row.outcome).toBe('ignored');
    expect(row.envelope_from).toBe('bounce@randomsender.com');
    expect(row.envelope_to).toBe('bills@payforfriend.com');
    expect(row.size_bytes).toBe(MAX_RAW_BYTES + 1);
    // We never opened it, so asserting a header From would be a lie.
    expect(row.header_from).toBeNull();
  });

  it('records a message that crashes the Worker, instead of losing it', async () => {
    // Without the catch-all the whole invocation throws and the message
    // vanishes from the record entirely.
    const db = memoryD1();
    const result = await handleIncomingEmail(
      {
        from: 'attacker@example.com',
        to: 'bills@payforfriend.com',
        rawSize: 100,
        get raw() {
          throw new Error('stream exploded');
        },
        forward: async () => {},
      },
      ENV,
      { db, events: { append: (r) => appendEvent(db, r, ENV) } },
    );
    expect(result.outcome).toBe(OUTCOMES.ERROR);
    expect(result.reason).toContain('handler_threw');
    const { rows } = await listEvents(db);
    expect(rows[0]).toMatchObject({ outcome: 'error', envelope_from: 'attacker@example.com' });
  });

  it('notifies on a worker error, stating the error, at moderate priority', async () => {
    // A crash is worth knowing about, so it is reported. It is NOT reported at
    // priority 4: the routed address is public, so mail that reliably breaks a
    // parser would otherwise be a stranger's alarm clock.
    const sent = [];
    const db = memoryD1();
    const result = await handleIncomingEmail(
      {
        from: 'attacker@example.com',
        to: 'bills@payforfriend.com',
        rawSize: 100,
        get raw() {
          throw new Error('boom');
        },
        forward: async () => {},
      },
      { ...ENV, NTFY_URL: 'https://ntfy.sh/topic' },
      {
        db,
        fetchImpl: async (url, init) => (sent.push({ url, init }), { ok: true, status: 200 }),
        events: { append: (r) => appendEvent(db, r, ENV) },
      },
    );
    expect(result.outcome).toBe(OUTCOMES.ERROR);
    expect(sent).toHaveLength(1);
    expect(sent[0].init.headers.Title).toContain('Worker error');
    expect(sent[0].init.headers.Priority).toBe('3');
    expect(sent[0].init.body).toContain('Error: handler_threw:boom');
    // Reported, and not lost.
    expect((await listEvents(db)).rows).toHaveLength(1);
  });

  it('still records every real biller outcome', async () => {
    const db = memoryD1();
    for (const name of ['scmu', 'sunrun']) {
      const bytes = fixtureBytes(name);
      await handleIncomingEmail(
        { from: ENVELOPES[name], to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
        { TRUSTED_AUTHSERV_IDS: 'mx.google.com' },
        { db, events: { append: (r) => appendEvent(db, r, {}) } },
      );
    }
    const { rows } = await listEvents(db);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.envelope_from).toBeTruthy();
      expect(r.envelope_to).toBe('bills@payforfriend.com');
      expect(r.recipients).toBeTruthy();
    }
  });
});

describe('dashboard surfaces unmatched mail', () => {
  const ignored = {
    received_at: '2026-11-30T06:00:00Z',
    outcome: 'ignored',
    reason: 'no_matching_route',
    header_from: 'hello@randomsender.com',
    envelope_from: 'bounce@randomsender.com',
    envelope_to: 'bills@payforfriend.com',
    recipients: '["bills@payforfriend.com"]',
    message_id: 'abc123@randomsender.com',
    subject: 'Totally unrelated newsletter',
    size_bytes: 306,
  };

  it('shows who sent it and where it landed', async () => {
    const html = renderDashboard({ rows: [ignored], env: {} });
    expect(html).toContain('hello@randomsender.com');
    expect(html).toContain('to bills@payforfriend.com');
    // The envelope sender differs from From, which is what a forward or a spoof
    // also looks like, so it is shown.
    expect(html).toContain('envelope bounce@randomsender.com');
    expect(html).toContain('abc123@randomsender.com');
    expect(html).toContain('no_matching_route');
  });

  it('shows every outcome in one list, matched or not', () => {
    const html = renderDashboard({
      rows: [ignored, { ...ignored, outcome: 'trigger' }, { ...ignored, outcome: 'ignored' }],
      env: {},
    });
    expect(html).toContain('emails received');
    // The per-outcome tally above the table was removed; the settings strip
    // still reports how many messages are shown.
    expect(html).toContain('3 shown');
  });

  it('banners a worker error, since it is deliberately not notified', () => {
    const html = renderDashboard({
      rows: [{ ...ignored, outcome: 'error', reason: 'handler_threw:boom' }],
      env: {},
    });
    expect(html).toContain('crashed the Worker');
    expect(html).toContain('handler_threw:boom');
    expect(html).toContain('denial-of-service');
  });

  it('handles a row with no From header at all', () => {
    const html = renderDashboard({
      rows: [{ ...ignored, header_from: null, subject: null, recipients: null }],
      env: {},
    });
    // Rendered as markup, not escaped into visible tags.
    expect(html).toContain('<span class="dim">no From header</span>');
    expect(html).not.toContain('&lt;span class=&quot;dim&quot;&gt;no From header');
  });

  it('still escapes a hostile From header', () => {
    const html = renderDashboard({
      rows: [{ ...ignored, header_from: '<script>alert(1)</script>@evil.test' }],
      env: {},
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('survives malformed recipients JSON rather than throwing', () => {
    const html = renderDashboard({
      rows: [{ ...ignored, envelope_to: null, recipients: '{not json' }],
      env: {},
    });
    expect(html).toContain('hello@randomsender.com');
  });
});

describe('dashboard explains a manual forward', () => {
  const row = {
    received_at: '2026-11-30T06:00:00Z',
    outcome: 'ignored',
    reason: 'manual_forward_of:no-reply@email.sunrun.com',
    header_from: 'me@gmail.com',
    envelope_to: 'bills@payforfriend.com',
  };

  it('names the cause and the fix, since the message is silent', () => {
    const html = renderDashboard({ rows: [row], env: {} });
    expect(html).toContain('forwarded by hand');
    expect(html).toContain('rewrites the <code>From</code> header');
    expect(html).toContain('breaks its DKIM');
    expect(html).toContain('no-reply@email.sunrun.com');
    expect(html).toContain('filter');
  });

  it('counts several and lists each original sender once', () => {
    const html = renderDashboard({
      rows: [row, row, { ...row, reason: 'manual_forward_of:scmu@utilities.santacruzca.gov' }],
      env: {},
    });
    expect(html).toContain('3 messages were forwarded by hand');
    expect(html).toContain('no-reply@email.sunrun.com, scmu@utilities.santacruzca.gov');
  });

  it('handles a forward whose original sender could not be read', () => {
    const html = renderDashboard({
      rows: [{ ...row, reason: 'manual_forward_not_supported' }],
      env: {},
    });
    expect(html).toContain('forwarded by hand');
    expect(html).not.toContain('original sender');
  });

  it('says nothing when no message was forwarded', () => {
    const html = renderDashboard({ rows: [{ ...row, reason: 'no_matching_route' }], env: {} });
    expect(html).not.toContain('forwarded by hand');
  });
});

describeSql('the matched bill is recorded for every outcome', () => {
  it('records it for an advance notice, which produces no payment request', async () => {
    // The quote is `not_a_trigger` here, so a bill_id taken from the quote
    // would be null — yet the notice plainly belongs to a bill, and "which
    // bill was this?" is the first question asked of a row that did not settle.
    const db = memoryD1();
    seedBill(db, { id: 'sunrun-john', routeId: 'sunrun', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
    const bytes = fixtureBytes('sunrun');
    const result = await handleIncomingEmail(
      { from: ENVELOPES.sunrun, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com' },
      { db, events: { append: (r) => appendEvent(db, r, {}) } },
    );
    expect(result.outcome).toBe(OUTCOMES.EXPECTATION);
    expect(result.quote.status).toBe('not_a_trigger');
    expect(result.billId).toBe('sunrun-john');
    const { rows } = await listEvents(db);
    expect(rows[0].bill_id).toBe('sunrun-john');
  });

  it('records it for a held receipt', async () => {
    const db = memoryD1();
    seedBill(db, { id: 'scmu-john', routeId: 'scmu', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
    const bytes = fixtureBytes('scmu');
    const result = await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      { TRUSTED_AUTHSERV_IDS: '' }, // DKIM unverifiable -> held
      { db, events: { append: (r) => appendEvent(db, r, {}) } },
    );
    expect(result.outcome).toBe(OUTCOMES.HELD);
    expect((await listEvents(db)).rows[0].bill_id).toBe('scmu-john');
  });

  it('records no bill when the biller matched but none is configured', async () => {
    const db = memoryD1();
    const bytes = fixtureBytes('scmu');
    const result = await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com' },
      { db, events: { append: (r) => appendEvent(db, r, {}) } },
    );
    expect(result.billId).toBeNull();
    expect(result.billMatch).toMatchObject({ ok: false, reason: 'no_bill_for_recipient' });
    expect((await listEvents(db)).rows[0].bill_id).toBeNull();
  });

  it('does not look a bill up for unmatched mail', async () => {
    // The routed address is public; an unpinned sender must not cost a query.
    const db = memoryD1();
    const { result } = await deliver(STRANGER, { db });
    expect(result.outcome).toBe(OUTCOMES.IGNORED);
    expect(result.billMatch).toBeNull();
  });
});

describeSql('a biller message that is not a receipt', () => {
  it('is recorded and reported as unmatched, never as needs attention', async () => {
    // The reported bug: SCMU's autopay-schedule confirmation produced a
    // "Needs attention" notification every time the schedule changed. It is
    // ordinary mail from a pinned biller, not a problem to look at.
    //
    // It is reported now, because every delivered message is — but as a silent
    // priority-1 "Didn't match", never as a problem and never with a request.
    const db = memoryD1();
    seedBill(db, { id: 'scmu-john', routeId: 'scmu', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
    const sent = [];
    const bytes = fixtureBytes('scmu-false');
    const result = await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com', NTFY_URL: 'https://ntfy.sh/t' },
      {
        db,
        fetchImpl: async (url, init) => (sent.push({ url, init }), { ok: true, status: 200 }),
        events: { append: (r) => appendEvent(db, r, {}) },
      },
    );

    expect(result.outcome).toBe(OUTCOMES.IGNORED);
    expect(result.reason).toBe('autopay_schedule_not_a_payment');
    expect(sent).toHaveLength(1);
    expect(sent[0].init.headers.Title).toContain("Didn't match");
    expect(sent[0].init.headers.Title).not.toContain('Needs attention');
    expect(sent[0].init.headers.Priority).toBe('1');
    expect(sent[0].init.body).toContain('Reason: autopay_schedule_not_a_payment');

    // Still in the log, with the biller named, because every delivered message
    // is recorded.
    const [row] = (await listEvents(db)).rows;
    expect(row).toMatchObject({
      outcome: 'ignored',
      reason: 'autopay_schedule_not_a_payment',
      route_id: 'scmu',
      header_from: 'scmu@utilities.santacruzca.gov',
    });
  });

  it('consumes no address and opens no settlement', async () => {
    const db = memoryD1();
    seedBill(db, { id: 'scmu-john', routeId: 'scmu', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
    const bytes = fixtureBytes('scmu-false');
    await handleIncomingEmail(
      { from: ENVELOPES.scmu, to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com' },
      { db },
    );
    const { allocateAddress } = await import('../src/store/bills.js');
    expect(await allocateAddress(db, { billId: 'scmu-john', dedupeKey: 'probe' })).toMatchObject({
      ok: true,
      position: 1,
    });
    const { listSettlements } = await import('../src/store/settlements.js');
    expect((await listSettlements(db)).rows).toHaveLength(0);
  });

  it('shows it in the dashboard email log', async () => {
    const html = renderDashboard({
      rows: [{
        received_at: '2026-12-13T01:37:54Z',
        outcome: 'ignored',
        reason: 'autopay_schedule_not_a_payment',
        route_id: 'scmu',
        provider: 'City of Santa Cruz Municipal Utilities',
        parser_id: 'scmu',
        header_from: 'scmu@utilities.santacruzca.gov',
        subject: 'Payment Email for Santa Cruz Municipal Utilities',
      }],
      env: {},
    });
    expect(html).toContain('autopay_schedule_not_a_payment');
    expect(html).toContain('City of Santa Cruz Municipal Utilities');
    // Nothing happened, and nothing is claimed to have.
    expect(html).not.toContain('payment requested');
    expect(html).not.toContain('no bill configured');
  });
});
