import { describe, it, expect } from 'vitest';
import { detectForwardedMessage, forwardReason, isForwardReason } from '../src/parse/forward.js';
import { classifyMessage, OUTCOMES } from '../src/ingest/classify.js';
import { routesFor, ROUTES } from '../src/registry/routes.js';
import { buildNotification } from '../src/notify/ntfy.js';
import { fixtureBytes, fixtureText, ENVELOPES } from './helpers.js';

/** What Gmail's Forward button actually produces. */
function manualForward({
  from = 'Me <me@gmail.com>',
  marker = '---------- Forwarded message ---------',
  originalFrom = 'Sunrun <no-reply@email.sunrun.com>',
  body = 'Your automatic ACH payment of $258.34 is scheduled for 12/1/2026.',
} = {}) {
  return [
    'Delivered-To: bills@payforfriend.com',
    'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com',
    // The decisive detail: Forward REWRITES From to the forwarder.
    `From: ${from}`,
    'To: bills@payforfriend.com',
    'Subject: Fwd: Your Sunrun automatic payment is scheduled',
    'Date: Sun, 30 Nov 2026 10:00:00 -0800',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    marker,
    `From: ${originalFrom}`,
    'Date: Wed, Nov 25, 2026 at 12:02 PM',
    'Subject: Your Sunrun automatic payment is scheduled',
    'To: <me@gmail.com>',
    '',
    body,
    '',
  ].join('\r\n');
}

const classify = (raw, env = { ENABLE_TEST_ROUTE: '1' }) =>
  classifyMessage({
    raw,
    envelopeFrom: 'me@gmail.com',
    envelopeTo: 'bills@payforfriend.com',
    routes: routesFor(env),
    trustedAuthservIds: ['mx.cloudflare.net'],
  });

describe('detectForwardedMessage', () => {
  it('recognises the markers the common clients write', () => {
    for (const marker of [
      '---------- Forwarded message ---------',
      '--- Forwarded message ---',
      'Begin forwarded message:',
      '-----Original Message-----',
    ]) {
      const hit = detectForwardedMessage([marker, 'From: Sunrun <no-reply@email.sunrun.com>']);
      expect(hit, marker).toBeTruthy();
      expect(hit.from, marker).toBe('no-reply@email.sunrun.com');
    }
  });

  it('pulls the original sender and subject out of the quoted headers', () => {
    const hit = detectForwardedMessage([
      '---------- Forwarded message ---------',
      'From: Sunrun <no-reply@email.sunrun.com>',
      'Date: Wed, Nov 25, 2026 at 12:02 PM',
      'Subject: Your Sunrun automatic payment is scheduled',
    ]);
    expect(hit.from).toBe('no-reply@email.sunrun.com');
    expect(hit.subject).toBe('Your Sunrun automatic payment is scheduled');
  });

  it('reports a forward even when the quoted From is unreadable', () => {
    const hit = detectForwardedMessage(['Begin forwarded message:', 'nothing useful here']);
    expect(hit).toMatchObject({ from: null });
  });

  it('does not misfire on a biller template that merely mentions forwarding', () => {
    // A false positive here silently discards a real receipt, so the markers
    // must match a whole line, not a substring.
    for (const line of [
      'Please do not forward this message to anyone.',
      'This message was forwarded message by our system',
      'Your original message has been received',
      'Forwarded messages are not supported',
    ]) {
      expect(detectForwardedMessage([line, 'From: x@y.com']), line).toBeNull();
    }
  });

  it('finds nothing in a real biller receipt', () => {
    expect(detectForwardedMessage([])).toBeNull();
  });
});

describe('forwardReason', () => {
  it('names the biller that was forwarded when it can', () => {
    expect(forwardReason({ from: 'no-reply@email.sunrun.com' })).toBe(
      'manual_forward_of:no-reply@email.sunrun.com',
    );
    expect(forwardReason({ from: null })).toBe('manual_forward_not_supported');
    expect(isForwardReason(forwardReason({ from: null }))).toBe(true);
    expect(isForwardReason('no_matching_route')).toBe(false);
  });
});

describe('a manually forwarded biller email', () => {
  it('is NOT claimed by the wildcard diagnostic route', () => {
    // The bug this fixes: it used to come out as `test` / `status_undetermined`,
    // which is true, useless, and names the wrong biller.
    const r = classify(manualForward());
    expect(r.routeId).toBeNull();
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.reason).toBe('manual_forward_of:no-reply@email.sunrun.com');
  });

  it('is reported the same way with the test route switched off', () => {
    const r = classify(manualForward(), {});
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.reason).toBe('manual_forward_of:no-reply@email.sunrun.com');
  });

  it('can never settle, whatever the body says', () => {
    // A forward re-wraps the body, destroying the biller's DKIM signature, so
    // even a completed receipt with a confirmation id is unusable.
    const r = classify(
      manualForward({
        originalFrom: 'scmu@utilities.santacruzca.gov',
        body: 'Successfully charged you $697.11 Confirmation 200734285107',
      }),
    );
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.dedupeKey).toBeNull();
    expect(r.facts).toBeNull();
  });

  it('is reported, at a priority that cannot wake anyone', () => {
    // Reported like everything else that arrives. The routed address is public,
    // so the defence against a stranger buzzing the phone is ntfy priority 1 —
    // delivered and listed, but no sound and no vibration — not silence in the
    // log, which only hid the one thing that explains a missing receipt.
    const note = buildNotification(classify(manualForward()), {
      NTFY_URL: 'https://ntfy.sh/topic',
    });
    expect(note.title).toContain("Didn't match");
    expect(note.body).toContain('sunrun');
    expect(note.priority).toBe(1);
    expect(note.click).toBeNull();
  });

  it('records the forwarder and the original sender for the dashboard', () => {
    const r = classify(manualForward());
    expect(r.source.headerFrom).toBe('me@gmail.com');
    expect(r.source.envelopeTo).toBe('bills@payforfriend.com');
    // The biller is in the reason, so the row says which forward failed.
    expect(r.reason).toContain('sunrun');
  });
});

describe('auto-forwarding is unaffected', () => {
  it('a filter auto-forward still parses and settles', () => {
    // An auto-forward preserves From and DKIM and adds no forwarded-message
    // block. It is the supported path and must not be caught by any of this.
    const r = classifyMessage({
      raw: fixtureBytes('scmu'),
      envelopeFrom: ENVELOPES.scmu,
      envelopeTo: 'bills@payforfriend.com',
      routes: routesFor({ ENABLE_TEST_ROUTE: '1' }),
      trustedAuthservIds: ['mx.google.com'],
    });
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(r.routeId).toBe('scmu');
  });

  it('every real fixture is untouched by forward detection', () => {
    for (const name of ['scmu', 'pge', 'sunrun', 'test', 'gmail-forwarding']) {
      const r = classifyMessage({
        raw: fixtureBytes(name),
        envelopeFrom: ENVELOPES[name] ?? 'x@y.z',
        routes: routesFor({ ENABLE_TEST_ROUTE: '1' }),
        trustedAuthservIds: ['mx.google.com'],
      });
      expect(r.reason ?? '', name).not.toContain('manual_forward');
    }
  });

  it('genuine diagnostic mail still reaches the test route', () => {
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      envelopeFrom: 'john.sender@gmail.com',
      routes: routesFor({ ENABLE_TEST_ROUTE: '1' }),
      trustedAuthservIds: ['mx.google.com'],
    });
    expect(r.routeId).toBe('test');
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
  });
});
