import { describe, it, expect, vi } from 'vitest';
import {
  buildNotification,
  sendNotification,
  formatCents,
  headerSafe,
  headerSafeUri,
  WALLET_SCHEME,
  walletUri,
} from '../src/notify/ntfy.js';
import { classifyMessage, OUTCOMES } from '../src/ingest/classify.js';
import { handleIncomingEmail } from '../src/ingest/handler.js';
import { ROUTES, TEST_ROUTE } from '../src/registry/routes.js';
import { fixtureBytes, fixtureText, ENVELOPES } from './helpers.js';

const TRUSTED = ['mx.google.com'];
const ENV = { NTFY_URL: 'https://ntfy.sh/payforfriend-test' };

function classified(name, extra = {}) {
  return classifyMessage({
    raw: extra.raw ?? fixtureBytes(name),
    envelopeFrom: ENVELOPES[name],
    routes: extra.routes ?? ROUTES,
    trustedAuthservIds: TRUSTED,
  });
}

describe('formatting', () => {
  it('renders cents as dollars', () => {
    expect(formatCents(69711)).toBe('697.11');
    expect(formatCents(35812)).toBe('358.12');
    expect(formatCents(0)).toBe('0.00');
    expect(formatCents(5)).toBe('0.05');
    expect(formatCents(100000)).toBe('1000.00');
    expect(formatCents(NaN)).toBeNull();
  });

  it('strips header values to one line of printable ASCII', () => {
    // Confirmation ids come from the email, so CRLF must not survive into a
    // header or the response could be split.
    expect(headerSafe('abc\r\nX-Evil: yes')).toBe('abc X-Evil: yes');
    expect(headerSafe('café — bill')).toBe('caf bill');
    expect(headerSafe('x'.repeat(300)).length).toBe(120);
  });

  it('uses a payment URI verbatim or drops it, never mangling it', () => {
    // headerSafe() substitutes characters and truncates. Either would silently
    // alter a bitcoin address, so a URI goes through a different gate: it is
    // returned exactly as given, or null.
    const uri = 'bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?amount=0.001';
    expect(headerSafeUri(uri)).toBe(uri);
    expect(headerSafeUri('bitcoin:bc1q\r\nX-Evil: yes')).toBeNull();
    expect(headerSafeUri('bitcoin:bc1q with spaces')).toBeNull();
    expect(headerSafeUri('bitcoin:caf\u00e9')).toBeNull();
    // The cap is generous enough to hold a BOLT11 invoice, which is long.
    expect(headerSafeUri(`lightning:${'x'.repeat(600)}`)).toBeTruthy();
    expect(headerSafeUri(`bitcoin:${'x'.repeat(2400)}`)).toBeNull();
    expect(headerSafeUri(null)).toBeNull();
  });
});

describe('buildNotification: content', () => {
  it('names the provider, the parser and the amount', () => {
    const note = buildNotification(classified('scmu'), ENV);
    expect(note.title).toBe('City of Santa Cruz Municipal Utilities - $697.11');
    expect(note.body).toContain('Amount charged: $697.11 (fee $0.00)');
    expect(note.body).toContain('Parser: scmu');
    expect(note.body).toContain('Paid: 2026-10-27');
    expect(note.body).toContain('Confirmation: 200734285107');
    // No `Outcome:` line: the word means nothing to whoever is paying, and the
    // title already says what this is.
    expect(note.body).not.toContain('Outcome:');
    // A clean trigger has no reason, so no Reason line either.
    expect(note.body).not.toContain('Reason:');
    expect(note.url).toBe('https://ntfy.sh/payforfriend-test');
  });

  it('shows PG&E’s fee, which is embedded in the amount string', () => {
    const note = buildNotification(classified('pge'), ENV);
    expect(note.title).toBe('Pacific Gas and Electric - $358.12');
    expect(note.body).toContain('Amount charged: $358.12 (fee $1.50)');
    expect(note.body).toContain('Parser: pge');
  });

  it('marks a scheduled notice as such, at low priority', () => {
    const note = buildNotification(classified('sunrun'), ENV);
    expect(note.title).toBe('Scheduled - Sunrun - $258.34');
    expect(note.body).toContain('Scheduled: 2026-12-01');
    expect(note.priority).toBe(2);
    expect(note.tags).toBe('calendar');
  });

  it('flags a held receipt and says why', () => {
    const r = classifyMessage({
      raw: fixtureBytes('scmu'),
      envelopeFrom: ENVELOPES.scmu,
      trustedAuthservIds: [],
    });
    const note = buildNotification(r, ENV);
    expect(note.title).toBe('HELD - City of Santa Cruz Municipal Utilities - $697.11');
    expect(note.body).toContain('no_trusted_authserv_configured');
    expect(note.tags).toBe('warning');
  });

  it('reports the test route’s provider and amount', () => {
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      routes: [...ROUTES, TEST_ROUTE],
      trustedAuthservIds: TRUSTED,
    });
    const note = buildNotification(r, { ...ENV, ENABLE_TEST_ROUTE: '1' });
    expect(note.title).toBe('Diagnostic test route (any sender) - $99.99');
    expect(note.body).toContain('Parser: test');
  });
});

describe('buildNotification: unmatched mail, crashes, and switched off', () => {
  it('reports mail that matched no route, but silently on the device', () => {
    // Every delivered message is reported now. The routed address is public, so
    // anyone who learns it can put a notification here; priority 1 is ntfy's
    // minimum and delivers without sound or vibration, which is what keeps that
    // from being a way to wake the operator at will.
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      envelopeFrom: 'stranger@evil.example',
      trustedAuthservIds: TRUSTED,
    });
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    const note = buildNotification(r, ENV);
    expect(note.title).toContain("Didn't match");
    expect(note.body).toContain("Didn't match any biller template.");
    expect(note.body).toContain(`Reason: ${r.reason}`);
    expect(note.priority).toBe(1);
    // Nothing to tap and nothing to confirm: an unmatched message has no
    // settlement, so it must never carry a wallet URI or a mark-paid action.
    expect(note.click).toBeNull();
    expect(note.actions).toBeNull();
    expect(note.body).not.toContain('bitcoin:');
  });

  it('states the error when the worker itself failed on a message', () => {
    const note = buildNotification(
      {
        outcome: OUTCOMES.ERROR,
        reason: 'handler_threw:Cannot read properties of null',
        facts: null,
        dedupeKey: null,
        dkim: null,
        routeId: null,
        source: {
          headerFrom: 'billing@biller.example',
          envelopeFrom: 'billing@biller.example',
          envelopeTo: 'bills@payforfriend.com',
          subject: 'Your receipt',
          recipients: [],
          messageId: null,
        },
      },
      ENV,
    );
    expect(note.title).toContain('Worker error');
    expect(note.body).toContain('The worker failed on this message.');
    expect(note.body).toContain('Error: handler_threw:Cannot read properties of null');
    expect(note.body).toContain('Subject: Your receipt');
    // Louder than unmatched mail, but not a Do-Not-Disturb bypass: crafted mail
    // that breaks a parser would otherwise be a stranger's alarm clock.
    expect(note.priority).toBe(3);
  });

  it('is disabled when no topic URL is configured', () => {
    expect(buildNotification(classified('scmu'), {})).toBeNull();
  });

  it('still notifies on needs_attention, which has no amount', () => {
    const raw = fixtureText('scmu').replace(/Total amount charged/g, 'Totl');
    const r = classified('scmu', { raw });
    const note = buildNotification(r, ENV);
    expect(note.title).toBe('Needs attention - City of Santa Cruz Municipal Utilities');
    expect(note.body).toContain('total_amount_charged_unparseable');
  });
});

describe('buildNotification: Click target safety', () => {
  it('carries no Click target while no release screen exists', () => {
    expect(buildNotification(classified('scmu'), ENV).click).toBeNull();
  });

  it('points at the release screen when one is configured', () => {
    const note = buildNotification(classified('scmu'), {
      ...ENV,
      RELEASE_BASE_URL: 'https://pay.example.com/',
    });
    expect(note.click).toBe(
      'https://pay.example.com/release/scmu%3A200734285107%3A2026-10-27%3A69711',
    );
  });

  it('NEVER emits a wallet URI as the Click target', () => {
    // Opening a wallet straight from the notification would bypass the
    // pinned-destination check that the release screen performs.
    for (const name of ['scmu', 'pge', 'sunrun']) {
      const note = buildNotification(classified(name), {
        ...ENV,
        RELEASE_BASE_URL: 'https://pay.example.com',
      });
      if (note?.click) {
        expect(note.click).not.toMatch(/^(bitcoin|lightning):/i);
        expect(note.click.startsWith('https://')).toBe(true);
      }
    }
  });
});

describe('sendNotification', () => {
  it('POSTs the expected headers and body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const out = await sendNotification(classified('scmu'), ENV, { fetchImpl });
    expect(out).toEqual({ notified: true, status: 200 });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://ntfy.sh/payforfriend-test');
    expect(init.method).toBe('POST');
    expect(init.headers.Title).toContain('697.11');
    expect(init.headers.Priority).toBe('4');
    expect(init.headers.Click).toBeUndefined();
    expect(init.body).toContain('Parser: scmu');
  });

  it('sends a bearer token when one is configured', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    await sendNotification(classified('scmu'), { ...ENV, NTFY_TOKEN: 'tk_123' }, { fetchImpl });
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer tk_123');
  });

  it('skips silently with no configuration and makes no request', async () => {
    const fetchImpl = vi.fn();
    expect(await sendNotification(classified('scmu'), {}, { fetchImpl })).toEqual({
      notified: false,
      skipped: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never throws when ntfy is unreachable', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ntfy down'));
    const out = await sendNotification(classified('scmu'), ENV, { fetchImpl });
    expect(out.notified).toBe(false);
    expect(out.error).toMatch(/ntfy down/);
  });
});

describe('handler integration', () => {
  it('notifies on a match and records it in the log', async () => {
    const bytes = fixtureBytes('scmu');
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const lines = [];
    const r = await handleIncomingEmail(
      {
        from: ENVELOPES.scmu,
        rawSize: bytes.length,
        raw: new Response(bytes).body,
        forward: vi.fn().mockResolvedValue(undefined),
      },
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com', ...ENV },
      { fetchImpl, log: (event, detail) => lines.push({ event, detail }) },
    );
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(lines.find((l) => l.event === 'ingest').detail.notified).toBe(true);
  });

  it('a dead notifier does not cost us the decision', async () => {
    const bytes = fixtureBytes('scmu');
    const fetchImpl = vi.fn().mockRejectedValue(new Error('boom'));
    const r = await handleIncomingEmail(
      {
        from: ENVELOPES.scmu,
        rawSize: bytes.length,
        raw: new Response(bytes).body,
        forward: vi.fn().mockResolvedValue(undefined),
      },
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com', ...ENV },
      { fetchImpl },
    );
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(r.notification.notified).toBe(false);
  });

  it('posts one silent notification for mail that matched no route', async () => {
    const bytes = fixtureBytes('test');
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    await handleIncomingEmail(
      {
        from: 'stranger@evil.example',
        rawSize: bytes.length,
        raw: new Response(bytes).body,
        forward: vi.fn().mockResolvedValue(undefined),
      },
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com', ...ENV },
      { fetchImpl },
    );
    // Exactly one: the ntfy publish. Unmatched mail still never reaches the
    // rate API, so a stranger cannot make this Worker call a third party.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(ENV.NTFY_URL);
    expect(init.headers.Priority).toBe('1');
    expect(init.headers.Title).toContain("Didn't match");
    expect(init.headers.Click).toBeUndefined();
    expect(init.headers.Actions).toBeUndefined();
  });
});

describe('which wallet app the tap opens', () => {
  const ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
  const BARE = `bitcoin:${ADDRESS}?amount=0.00001627`;
  const quote = {
    status: 'ok',
    sats: 1627,
    btc: '0.00001627',
    satsDisplay: '1,627',
    address: ADDRESS,
    addressPosition: 1,
    remaining: 5,
    isLast: false,
    replay: false,
    uri: BARE,
    rate: { usdPerBtc: 60240.92, source: 'coinbase', asOf: '2026-11-30T04:53:59.237Z' },
    policy: { spreadBps: 200, spreadFavours: 'btc_payer' },
  };
  const result = {
    outcome: OUTCOMES.TRIGGER,
    routeId: 'scmu',
    dedupeKey: 'scmu:1:2026-10-27:100',
    facts: { total_charged_cents: 100, payment_date: '2026-10-27' },
  };

  it('targets Blue Wallet for on-chain and Strike for Lightning', () => {
    // A plain bitcoin: link is resolved non-deterministically by iOS when more
    // than one wallet is installed, so the Pay button names the app.
    expect(WALLET_SCHEME.onchain).toBe('bluewallet:');
    expect(WALLET_SCHEME.lightning).toBe('strike:');
    expect(walletUri('onchain', BARE)).toBe(`bluewallet:${BARE}`);
    // Strike takes the BARE invoice: no `lightning:` between scheme and bolt11.
    expect(walletUri('lightning', 'lightning:lnbc1abc')).toBe('strike:lnbc1abc');
    expect(walletUri('lightning', 'lnbc1abc')).toBe('strike:lnbc1abc');
    // An unknown rail gets no button rather than a guessed scheme.
    expect(walletUri('ecash', BARE)).toBeNull();

    const note = buildNotification(result, ENV, { quote });
    expect(note.actions).toContain(`view, Pay invoice, bluewallet:${BARE}`);
  });

  it('offers exactly two buttons, and the bare uri in the body', () => {
    // No copy button at all: ntfy's `copy` action is filtered out by the iOS
    // client (supportedActions = ["view", "http"]), so it drew nothing there.
    // The bare URI in the body is how it gets copied on any client, and it is
    // never app-prefixed — a prefix is not a payable BIP-21 URI.
    const note = buildNotification(result, ENV, { quote });
    expect(note.actions).not.toContain('Copy invoice');
    expect(note.actions.split(';')).toHaveLength(1); // no mark-paid link in ENV
    expect(note.actions).toContain('view, Pay invoice,');
    expect(note.body).toContain(BARE);
    expect(note.body).not.toContain('bluewallet:');
  });

  it('offers no click target on a payment request', () => {
    // The whole notification would be tappable, and a brush of the body would
    // open a wallet with a payment prefilled.
    const note = buildNotification(result, ENV, { quote });
    expect(note.click).toBeNull();
  });

  it('carries no emoji tags on a payment request', () => {
    // ntfy renders tags matching emoji short codes in FRONT OF THE TITLE.
    const note = buildNotification(result, ENV, { quote });
    expect(note.tags).toBeNull();
  });

  it('keeps the bare bitcoin: URI in the body', () => {
    // A phone without Blue Wallet still needs an address it can copy or scan.
    const note = buildNotification(result, ENV, { quote });
    expect(note.body).toContain(BARE);
    expect(note.body).not.toContain('bluewallet:');
  });

  it('is not overridable by the environment', () => {
    // Hardcoded on purpose: an env var would default to empty on a fresh
    // deployment, which is the behaviour established to be wrong.
    const note = buildNotification(result, { ...ENV, WALLET_URI_PREFIX: 'fedi' }, { quote });
    expect(note.actions).toContain(`view, Pay invoice, bluewallet:${BARE}`);
    expect(note.actions).not.toContain('fedi');
  });

  it('drops a payment button whose URI is not clean ASCII', () => {
    const note = buildNotification(result, ENV, {
      quote: { ...quote, uri: 'bitcoin:bc1q\r\nX-Evil: yes' },
    });
    expect(note.click).toBeNull();
    // Header injection via the action list is the risk here: a CRLF would end
    // the header. The mark-paid button survives; the payment ones do not.
    expect(note.actions || '').not.toContain('X-Evil');
    expect(note.actions || '').not.toContain('Pay invoice');
  });

  it('prefers a release screen over the wallet link when one is configured', () => {
    const note = buildNotification(result, { ...ENV, RELEASE_BASE_URL: 'https://pff.example' }, { quote });
    expect(note.click).toBe('https://pff.example/release/scmu%3A1%3A2026-10-27%3A100');
  });
});

describe('the advance-notice heads up', () => {
  const result = {
    outcome: OUTCOMES.EXPECTATION,
    routeId: 'sunrun',
    reason: 'advance_notice',
    facts: { total_charged_cents: 25834, scheduled_date: '2026-12-01' },
  };

  it('puts the instruction last, after the receipt facts', () => {
    // Inserted mid-body it read as "Scheduled: … / heads up / Parser: …", with
    // the instruction buried between two facts.
    const note = buildNotification(result, ENV, {
      quote: { status: 'not_a_trigger' },
      scheduledCheck: { ok: true, dueOn: '2026-12-02' },
    });
    const body = note.body;
    expect(body.indexOf('Parser:')).toBeLessThan(body.indexOf('No payment request yet'));
    expect(body.indexOf('Parser:')).toBeGreaterThan(-1);
    expect(body.trimEnd().endsWith('to confirm and pay then.')).toBe(true);
  });

  it('says nothing extra when no check was booked', () => {
    const note = buildNotification(result, ENV, { quote: { status: 'not_a_trigger' } });
    expect(note.body).not.toContain('heads up');
  });

  it('carries no payment request', () => {
    const note = buildNotification(result, ENV, {
      quote: { status: 'not_a_trigger' },
      scheduledCheck: { ok: true, dueOn: '2026-12-02' },
    });
    expect(note.click).toBeNull();
    expect(note.body).not.toContain('bitcoin:');
  });
});

describe('a refused publish explains itself', () => {
  const result = {
    outcome: OUTCOMES.TRIGGER,
    routeId: 'scmu',
    dedupeKey: 'scmu:1:2026-12-18:33573',
    facts: { total_charged_cents: 33573, payment_date: '2026-12-18' },
  };

  it('records the status and the body when ntfy rejects it', async () => {
    // This was the whole bug: a non-2xx came back as `notified: false` with no
    // `error`, and only `error` is persisted — so days of undelivered
    // notifications looked indistinguishable from "notifications are off".
    const out = await sendNotification(result, ENV, {
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        text: async () => '{"code":42901,"http":429,"error":"limit reached: daily message quota reached"}',
      }),
    });
    expect(out.notified).toBe(false);
    expect(out.status).toBe(429);
    expect(out.error).toContain('http_429');
    expect(out.error).toContain('daily message quota reached');
  });

  it('still reports the status when there is no body to read', async () => {
    const out = await sendNotification(result, ENV, {
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        text: async () => {
          throw new Error('no body');
        },
      }),
    });
    expect(out.error).toBe('http_503');
  });

  it('clips a long body rather than storing all of it', async () => {
    const out = await sendNotification(result, ENV, {
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => 'x'.repeat(5000) }),
    });
    expect(out.error.length).toBeLessThan(220);
  });

  it('reports success without an error', async () => {
    const out = await sendNotification(result, ENV, {
      fetchImpl: async () => ({ ok: true, status: 200 }),
    });
    expect(out).toMatchObject({ notified: true, status: 200 });
    expect(out.error).toBeUndefined();
  });
});
