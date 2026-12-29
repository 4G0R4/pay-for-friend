import { describe, it, expect, vi } from 'vitest';
import { classifyMessage, OUTCOMES } from '../src/ingest/classify.js';
import { handleIncomingEmail } from '../src/ingest/handler.js';
import { ROUTES, TEST_ROUTE, routesFor } from '../src/registry/routes.js';
import { matchRoute } from '../src/parse/index.js';
import { fixtureBytes, fixtureText, ENVELOPES } from './helpers.js';

const TRUSTED = ['mx.google.com'];
const WITH_TEST = [...ROUTES, TEST_ROUTE];

describe('test route: off unless explicitly enabled', () => {
  it('is absent from the production route set', () => {
    expect(ROUTES.find((r) => r.id === 'test')).toBeUndefined();
    expect(routesFor({})).toEqual(ROUTES);
    expect(routesFor({ ENABLE_TEST_ROUTE: '' })).toEqual(ROUTES);
    expect(routesFor({ ENABLE_TEST_ROUTE: '0' })).toEqual(ROUTES);
    expect(routesFor({ ENABLE_TEST_ROUTE: 'false' })).toEqual(ROUTES);
  });

  it('is appended only for truthy values', () => {
    expect(routesFor({ ENABLE_TEST_ROUTE: '1' })).toHaveLength(ROUTES.length + 1);
    expect(routesFor({ ENABLE_TEST_ROUTE: true })).toHaveLength(ROUTES.length + 1);
  });

  it('an ordinary email is still ignored while the route is off', () => {
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      envelopeFrom: 'john.sender@gmail.com',
      routes: ROUTES,
      trustedAuthservIds: TRUSTED,
    });
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
  });
});

describe('test route: accepts any sender when enabled', () => {
  it('parses test.eml from an arbitrary Gmail address', () => {
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      envelopeFrom: 'john.sender@gmail.com',
      routes: WITH_TEST,
      trustedAuthservIds: TRUSTED,
    });
    expect(r.routeId).toBe('test');
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(r.facts.total_charged_cents).toBe(9999); // "charged you $99.99"
    expect(r.facts.status).toBe('completed');
    expect(r.facts.payment_date).toBe('2026-11-26');
  });

  it('matches regardless of which address it came from', () => {
    for (const from of ['a@b.example', 'someone@proton.me', 'x@y.co.uk']) {
      const raw = fixtureText('test').replace(
        'From: John S <john.sender@gmail.com>',
        `From: Someone <${from}>`,
      );
      const r = classifyMessage({ raw, routes: WITH_TEST, trustedAuthservIds: TRUSTED });
      expect(r.routeId).toBe('test');
      expect(r.facts.total_charged_cents).toBe(9999);
    }
  });

  it('keeps exactly-once dedupe by deriving the key from Message-ID', () => {
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      routes: WITH_TEST,
      trustedAuthservIds: TRUSTED,
    });
    // Replaying the identical message must produce the identical key.
    const again = classifyMessage({
      raw: fixtureBytes('test'),
      routes: WITH_TEST,
      trustedAuthservIds: TRUSTED,
    });
    expect(r.dedupeKey).toBe(again.dedupeKey);
    expect(r.dedupeKey).toMatch(/^test:.+:2026-11-26:9999$/);
  });
});

describe('test route: cannot undermine the real ones', () => {
  it('never shadows a real biller, even though it matches everything', () => {
    // Wildcard routes are matched LAST, so SCMU still wins its own mail.
    const r = classifyMessage({
      raw: fixtureBytes('scmu'),
      envelopeFrom: ENVELOPES.scmu,
      routes: WITH_TEST,
      trustedAuthservIds: TRUSTED,
    });
    expect(r.routeId).toBe('scmu');
    expect(r.facts.total_charged_cents).toBe(69711);
  });

  it('is ordered last by matchRoute regardless of array position', () => {
    const { route } = matchRoute(
      { headerFrom: 'scmu@utilities.santacruzca.gov' },
      [TEST_ROUTE, ...ROUTES], // wildcard deliberately placed FIRST
    );
    expect(route.id).toBe('scmu');
  });

  it('still requires a trusted authserv-id before it can trigger', () => {
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      routes: WITH_TEST,
      trustedAuthservIds: [],
    });
    expect(r.outcome).toBe(OUTCOMES.HELD);
    expect(r.reason).toBe('no_trusted_authserv_configured');
  });

  it('holds when the sender has no passing DKIM at all', () => {
    const raw = fixtureText('test').replace(/dkim=pass/g, 'dkim=none');
    const r = classifyMessage({ raw, routes: WITH_TEST, trustedAuthservIds: TRUSTED });
    expect(r.outcome).toBe(OUTCOMES.HELD);
    expect(r.reason).toBe('no_dkim_pass_for_pinned_domain');
  });

  it('refuses a body with no charge language', () => {
    const raw = fixtureText('test').replace(/[Ss]uccessfully charged you/g, 'Hello there');
    const r = classifyMessage({ raw, routes: WITH_TEST, trustedAuthservIds: TRUSTED });
    expect(r.outcome).toBe(OUTCOMES.NEEDS_ATTENTION);
    expect(r.reason).toBe('status_undetermined');
  });
});

describe('test route: through the handler', () => {
  it('activates from the env var alone', async () => {
    const bytes = fixtureBytes('test');
    const lines = [];
    const r = await handleIncomingEmail(
      {
        from: 'john.sender@gmail.com',
        rawSize: bytes.length,
        raw: new Response(bytes).body,
        forward: vi.fn().mockResolvedValue(undefined),
      },
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com', ENABLE_TEST_ROUTE: '1' },
      { log: (event, detail) => lines.push({ event, detail }) },
    );
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(lines.find((l) => l.event === 'ingest').detail.cents).toBe(9999);
  });
});

describe('the wildcard route is always matched LAST', () => {
  it('is appended at the end by routesFor', () => {
    const routes = routesFor({ ENABLE_TEST_ROUTE: '1' });
    expect(routes[routes.length - 1].id).toBe('test');
  });

  it('loses to a real biller even when listed FIRST', () => {
    // matchRoute partitions on `from_any` rather than trusting array order, so
    // a wildcard cannot shadow a pinned biller however the list is built.
    const reordered = [TEST_ROUTE, ...ROUTES];
    for (const [name, from] of [
      ['scmu', 'scmu@utilities.santacruzca.gov'],
      ['pge', 'donotreply@billpay.pge.com'],
      ['sunrun', 'no-reply@email.sunrun.com'],
      ['gmail-forwarding', 'forwarding-noreply@google.com'],
    ]) {
      expect(matchRoute({ headerFrom: from, envelopeFrom: from }, reordered).route.id).toBe(name);
    }
  });

  it('loses to a real biller matched on domain alone', () => {
    const reordered = [TEST_ROUTE, ...ROUTES];
    const hit = matchRoute(
      { headerFrom: 'someone-new@billpay.pge.com', envelopeFrom: 'x@kubra.billpay.pge.com' },
      reordered,
    );
    expect(hit.route.id).toBe('pge');
  });

  it('still catches genuine diagnostic mail from an unpinned sender', () => {
    const hit = matchRoute(
      { headerFrom: 'john.sender@gmail.com', envelopeFrom: 'john.sender@gmail.com' },
      [TEST_ROUTE, ...ROUTES],
    );
    expect(hit.route.id).toBe('test');
  });

  it('every real route sorts ahead of every wildcard route', () => {
    // The property, stated directly: no route with from_any may precede one
    // without it, whatever order they arrive in.
    const shuffled = [TEST_ROUTE, ...ROUTES, { ...TEST_ROUTE, id: 'test2' }];
    const hit = matchRoute(
      { headerFrom: 'scmu@utilities.santacruzca.gov', envelopeFrom: 'x@mgi4.utilities.santacruzca.gov' },
      shuffled,
    );
    expect(hit.route.from_any).toBeFalsy();
  });
});
