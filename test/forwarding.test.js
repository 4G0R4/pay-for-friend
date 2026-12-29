import { describe, it, expect } from 'vitest';
import { classifyMessage, OUTCOMES } from '../src/ingest/classify.js';
import { buildNotification } from '../src/notify/ntfy.js';
import { parseReceipt } from '../src/parse/index.js';
import { handleIncomingEmail } from '../src/ingest/handler.js';
import { ROUTES, routeById } from '../src/registry/routes.js';
import { fixtureBytes, fixtureText } from './helpers.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';

const TRUSTED = ['mx.google.com'];
const ENV = { NTFY_URL: 'https://ntfy.sh/payforfriend-test' };
const CONFIRM = 'https://mail-settings.google.com/mail/vf-%5BANGjdJ_EXAMPLE_CONFIRM_TOKEN%5D-EXAMPLE';
const CANCEL = 'https://mail-settings.google.com/mail/uf-%5BANGjdJ_EXAMPLE_CANCEL_TOKEN%5D-EXAMPLE';

function classified(raw = fixtureBytes('gmail-forwarding'), trusted = TRUSTED) {
  return classifyMessage({
    raw,
    envelopeFrom: 'SRS0=gG1O=pj=google.com=forwarding-noreply@payforfriend.com',
    envelopeTo: 'bills@payforfriend.com',
    routes: ROUTES,
    trustedAuthservIds: trusted,
  });
}

/** The fixture with its body rewritten, for the adversarial cases. */
function withBody(replacer) {
  return replacer(fixtureText('gmail-forwarding'));
}

describe('parse: the two links are told apart', () => {
  it('extracts the confirm link, the cancel link, and who asked', () => {
    const r = parseReceipt({ raw: fixtureBytes('gmail-forwarding'), routes: ROUTES });
    expect(r.ok).toBe(true);
    expect(r.facts).toMatchObject({
      kind: 'verification',
      action: 'confirm_gmail_forwarding',
      requester: 'john.smith@gmail.com',
      target: 'bills@payforfriend.com',
      confirm_url: CONFIRM,
      cancel_url: CANCEL,
    });
  });

  it('picks the confirm link by its path, not by position', () => {
    // Gmail puts /mail/vf- first today. If a template change swapped them,
    // taking "the first URL" would silently CANCEL the forwarding instead.
    const swapped = withBody((t) =>
      t.replace(CONFIRM, '@@TMP@@').replace(CANCEL, CONFIRM).replace('@@TMP@@', CANCEL),
    );
    const r = parseReceipt({ raw: swapped, routes: ROUTES });
    expect(r.ok).toBe(true);
    expect(r.facts.confirm_url).toBe(CONFIRM);
    expect(r.facts.cancel_url).toBe(CANCEL);
  });

  it('refuses when there is no confirm link at all', () => {
    const r = parseReceipt({ raw: withBody((t) => t.replace(CONFIRM, CANCEL)), routes: ROUTES });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no_confirmation_link');
  });

  it('refuses when the requester cannot be read', () => {
    const r = parseReceipt({
      raw: withBody((t) => t.replace('has requested to automatically forward mail', 'did something')),
      routes: ROUTES,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('requester_unparseable');
  });
});

describe('parse: a link to anywhere else is refused', () => {
  // The notification turns this URL into a tappable "Confirm" link, so the host
  // allowlist is the control that matters most in this whole route.
  const cases = [
    ['an attacker-controlled host', 'https://mail-settings.google.com.evil.test/mail/vf-x'],
    ['a lookalike host', 'https://mail-settings-google.com/mail/vf-x'],
    ['a Google host that is not pinned', 'https://sites.google.com/mail/vf-x'],
    ['plain http', 'http://mail-settings.google.com/mail/vf-x'],
    ['an open redirect off a pinned host', 'https://mail-settings.google.com.attacker.test/mail/vf-x'],
  ];
  for (const [label, url] of cases) {
    it(`rejects ${label}`, () => {
      const r = parseReceipt({ raw: withBody((t) => t.replace(CONFIRM, url)), routes: ROUTES });
      expect(r.ok).toBe(false);
      // Either no candidate survived host filtering, or validation caught it.
      expect(['no_confirmation_link', 'confirm_url_host_not_allowed', 'confirm_url_not_https'])
        .toContain(r.reason);
    });
  }

  it('rejects embedded credentials, a classic disguise', () => {
    const r = parseReceipt({
      raw: withBody((t) =>
        t.replace(CONFIRM, 'https://mail-settings.google.com@evil.test/mail/vf-x'),
      ),
      routes: ROUTES,
    });
    expect(r.ok).toBe(false);
  });

  it('ignores the support link that is legitimately in every one of these', () => {
    const r = parseReceipt({ raw: fixtureBytes('gmail-forwarding'), routes: ROUTES });
    expect(r.facts.confirm_url).not.toContain('support.google.com');
  });
});

describe('classify: action_required, never a settlement', () => {
  it('matches the route and asks for a confirmation', () => {
    const r = classified();
    expect(r.routeId).toBe('gmail-forwarding');
    expect(r.outcome).toBe(OUTCOMES.ACTION_REQUIRED);
    expect(r.reason).toBe('confirm_gmail_forwarding');
    // Nothing dedupable, because nothing is ever settled from it.
    expect(r.dedupeKey).toBeNull();
  });

  it('holds it when DKIM is unverified, so no unauthenticated link is offered', () => {
    for (const trusted of [[], ['mx.evil.test']]) {
      const r = classified(fixtureBytes('gmail-forwarding'), trusted);
      expect(r.outcome).toBe(OUTCOMES.HELD);
    }
  });

  it('ignores a forwarding confirmation from an impostor sender', () => {
    const r = classified(
      withBody((t) => t.replace('From: Gmail Team <forwarding-noreply@google.com>', 'From: Gmail Team <forwarding-noreply@gooogle.com>')),
    );
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.reason).toBe('no_matching_route');
  });

  it('declares itself a verification route that can never settle', () => {
    const route = routeById('gmail-forwarding');
    expect(route.email_kind).toBe('verification');
    expect(route.amount_source).toBeNull();
    expect(route.settlement).toBeNull();
  });
});

describe('notify: the confirmation link is the Click target', () => {
  it('puts the link in Click and in the body, and names who asked', () => {
    const note = buildNotification(classified(), ENV);
    expect(note.click).toBe(CONFIRM);
    expect(note.title).toContain('Confirm');
    expect(note.title).toContain('Gmail forwarding confirmation');
    expect(note.body).toContain('john.smith@gmail.com asked Gmail to forward mail to');
    expect(note.body).toContain('bills@payforfriend.com');
    expect(note.body).toContain('Nothing is forwarded until you do.');
    expect(note.body).toContain(CONFIRM);
  });

  it('tells the user that ignoring it is a valid answer', () => {
    const note = buildNotification(classified(), ENV);
    expect(note.body).toContain('If you did not set this up, ignore it');
  });

  it('never surfaces the cancel link', () => {
    // One tap on it would cancel the forwarding instead of enabling it.
    const note = buildNotification(classified(), ENV);
    expect(note.click).not.toContain('/mail/uf-');
    expect(note.body).not.toContain(CANCEL);
  });

  it('carries no payment request and no wallet scheme', () => {
    const note = buildNotification(classified(), ENV, { quote: { status: 'not_a_trigger' } });
    expect(note.body).not.toContain('bitcoin:');
    expect(note.body).not.toContain('bluewallet:');
    expect(note.body).not.toContain('sats');
  });

  it('offers no link when the message was held', () => {
    const note = buildNotification(classified(fixtureBytes('gmail-forwarding'), []), ENV);
    expect(note.title).toContain('HELD');
    expect(note.click).toBeNull();
    expect(note.body).not.toContain('mail-settings.google.com');
  });
});

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;

describeSql('end to end: it cannot touch money', () => {
  it('consumes no address, books no check, and quotes nothing', async () => {
    const db = memoryD1();
    seedBill(db, { id: 'scmu-john', routeId: 'scmu', recipient: 'john.smith@gmail.com', addresses: ADDRESSES });
    const sent = [];
    const bytes = fixtureBytes('gmail-forwarding');
    const result = await handleIncomingEmail(
      {
        from: 'SRS0=gG1O=pj=google.com=forwarding-noreply@payforfriend.com',
        to: 'bills@payforfriend.com',
        raw: bytes,
        rawSize: bytes.length,
        forward: async () => {},
      },
      { ...ENV, TRUSTED_AUTHSERV_IDS: 'mx.google.com' },
      {
        db,
        fetchImpl: async (url, init) => {
          sent.push({ url, headers: init.headers, body: init.body });
          return { ok: true, status: 200 };
        },
      },
    );

    expect(result.outcome).toBe(OUTCOMES.ACTION_REQUIRED);
    expect(result.quote.status).toBe('not_a_trigger');
    expect(result.scheduledCheck).toBeNull();
    expect(sent[0].headers.Click).toBe(CONFIRM);

    const { allocateAddress } = await import('../src/store/bills.js');
    const probe = await allocateAddress(db, { billId: 'scmu-john', dedupeKey: 'probe' });
    expect(probe).toMatchObject({ ok: true, position: 1 });
  });

  it('does not record the confirmation link in the audit log', async () => {
    // A one-time capability URL. Anyone reading the row could enable the
    // forwarding, and the row long outlives the link's usefulness.
    const db = memoryD1();
    const bytes = fixtureBytes('gmail-forwarding');
    const { appendEvent } = await import('../src/store/events.js');
    await handleIncomingEmail(
      { from: 'x@y.z', to: 'bills@payforfriend.com', raw: bytes, rawSize: bytes.length, forward: async () => {} },
      { ...ENV, TRUSTED_AUTHSERV_IDS: 'mx.google.com' },
      {
        db,
        fetchImpl: async () => ({ ok: true, status: 200 }),
        events: { append: (r) => appendEvent(db, r, {}) },
      },
    );

    const { results } = await db.prepare('SELECT * FROM ingest_events').bind().all();
    expect(results).toHaveLength(1);
    // Scan every persisted column, not a hand-picked few.
    const persisted = JSON.stringify(results[0]);
    expect(persisted).not.toContain('mail-settings.google.com');
    expect(persisted).not.toContain('vf-');
    // The decision itself IS recorded, so the event is not invisible.
    expect(results[0]).toMatchObject({
      outcome: 'action_required',
      route_id: 'gmail-forwarding',
      reason: 'confirm_gmail_forwarding',
    });
  });
});
