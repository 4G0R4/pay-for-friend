import { describe, it, expect, vi } from 'vitest';
import { classifyMessage, dkimVerdict, dedupeKeyFor, OUTCOMES } from '../src/ingest/classify.js';
import { handleIncomingEmail, MAX_RAW_BYTES } from '../src/ingest/handler.js';
import { ROUTES } from '../src/registry/routes.js';
import { fixtureBytes, fixtureText, ENVELOPES } from './helpers.js';

const TRUSTED = ['mx.google.com'];

function classify(name, opts = {}) {
  return classifyMessage({
    raw: opts.raw ?? fixtureBytes(name),
    envelopeFrom: opts.envelopeFrom ?? ENVELOPES[name],
    trustedAuthservIds: opts.trustedAuthservIds ?? TRUSTED,
  });
}

describe('classify: outcomes', () => {
  it('SCMU completed receipt is the only shape that may trigger', () => {
    const r = classify('scmu');
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(r.reason).toBeNull();
    expect(r.dkim.verified).toBe(true);
    expect(r.dedupeKey).toBe('scmu:200734285107:2026-10-27:69711');
  });

  it('PG&E completed receipt triggers, with the fee inside the total', () => {
    const r = classify('pge');
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(r.facts.total_charged_cents).toBe(35812);
    expect(r.dedupeKey).toBe('pge:101112:2026-09-22:35812');
  });

  it('Sunrun advance notice becomes an expectation, never a trigger', () => {
    const r = classify('sunrun');
    expect(r.outcome).toBe(OUTCOMES.EXPECTATION);
    expect(r.reason).toBe('advance_notice');
    expect(r.dedupeKey).toBeNull();
  });

  it('an unknown sender is ignored outright', () => {
    const raw = fixtureText('scmu').replace(
      'From: scmu@utilities.santacruzca.gov',
      'From: attacker@evil.example',
    );
    const r = classify('scmu', { raw, envelopeFrom: 'attacker@evil.example' });
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.facts).toBeNull();
  });

  it('a route-matching but unparseable message needs attention', () => {
    const raw = fixtureText('scmu').replace(/Total amount charged/g, 'Totl amnt chrgd');
    const r = classify('scmu', { raw });
    expect(r.outcome).toBe(OUTCOMES.NEEDS_ATTENTION);
    expect(r.reason).toBe('total_amount_charged_unparseable');
  });
});

describe('classify: authentication is load-bearing', () => {
  it('holds when no trusted authserv-id is configured (fail closed)', () => {
    const r = classify('scmu', { trustedAuthservIds: [] });
    expect(r.outcome).toBe(OUTCOMES.HELD);
    expect(r.reason).toBe('no_trusted_authserv_configured');
  });

  it('holds when the AR header was stamped by an untrusted MTA', () => {
    const r = classify('scmu', { trustedAuthservIds: ['mx.ourboundary.example'] });
    expect(r.outcome).toBe(OUTCOMES.HELD);
    expect(r.reason).toBe('untrusted_authserv_id');
  });

  it('holds when DKIM did not pass for the pinned domain', () => {
    // The ARC-Authentication-Results header appears FIRST in these forwarded
    // messages and carries the same substrings, so target the REAL header: a
    // greedy prefix forces the match onto the last occurrence.
    const raw = fixtureText('scmu').replace(
      /([\s\S]*)dkim=pass header\.i=@mgi4\.utilities\.santacruzca\.gov/,
      '$1dkim=fail header.i=@mgi4.utilities.santacruzca.gov',
    );
    const narrowed = ROUTES.map((x) =>
      x.id === 'scmu' ? { ...x, dkim_domains: ['mgi4.utilities.santacruzca.gov'] } : x,
    );
    const r = classifyMessage({
      raw,
      envelopeFrom: ENVELOPES.scmu,
      routes: narrowed,
      trustedAuthservIds: TRUSTED,
    });
    expect(r.outcome).toBe(OUTCOMES.HELD);
    expect(r.reason).toBe('no_dkim_pass_for_pinned_domain');
  });

  it('ignores a forged AR header injected BELOW the one our MTA stamped', () => {
    // Our receiving MTA prepends its AR header, so anything the sender authored
    // sits below it and must carry no weight.
    const forged =
      'Authentication-Results: mx.google.com; dkim=pass header.i=@evil.example\r\n';
    const raw = fixtureText('scmu').replace(
      /\nDKIM-Signature:/,
      `\n${forged}DKIM-Signature:`,
    );
    const r = classify('scmu', { raw });
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(r.dkim.passedDomains).not.toContain('evil.example');
  });

  it('never consults ARC-Authentication-Results, which a forwarder controls', () => {
    // ARC sits above the real header in forwarded mail. Trusting it would let
    // any intermediary vouch for any domain.
    const raw = fixtureText('scmu').replace(
      'ARC-Authentication-Results: i=1;',
      'ARC-Authentication-Results: i=1; dkim=pass header.i=@evil.example;',
    );
    const narrowed = ROUTES.map((x) =>
      x.id === 'scmu' ? { ...x, dkim_domains: ['evil.example'] } : x,
    );
    const r = classifyMessage({
      raw,
      envelopeFrom: ENVELOPES.scmu,
      routes: narrowed,
      trustedAuthservIds: TRUSTED,
    });
    expect(r.dkim.verified).toBe(false);
    expect(r.outcome).toBe(OUTCOMES.HELD);
  });

  it('dkimVerdict reads multiple results from one header', () => {
    const header = [
      'mx.google.com; dkim=pass header.i=@a.example header.s=x;',
      'dkim=fail header.i=@b.example; spf=pass',
    ].join(' ');
    const v = dkimVerdict([header], { dkim_domains: ['a.example'] }, TRUSTED);
    expect(v.verified).toBe(true);
    expect(v.passedDomains).toEqual(['a.example']);
  });
});

describe('dedupeKeyFor', () => {
  it('is composite, so six-digit confirmation ids cannot collide across months', () => {
    const sept = { biller_id: 'pge', status: 'completed', confirmation_id: '101112', payment_date: '2026-09-22', total_charged_cents: 35812 };
    const oct = { ...sept, payment_date: '2026-10-22', total_charged_cents: 41020 };
    expect(dedupeKeyFor(sept)).not.toBe(dedupeKeyFor(oct));
  });

  it('is null without a confirmation id, and for scheduled notices', () => {
    expect(dedupeKeyFor({ biller_id: 'x', status: 'completed', confirmation_id: null })).toBeNull();
    expect(dedupeKeyFor({ biller_id: 'x', status: 'scheduled', confirmation_id: 'a' })).toBeNull();
  });
});

describe('handler: the I/O edge', () => {
  function fakeMessage(name, { raw } = {}) {
    const bytes = raw ? new TextEncoder().encode(raw) : fixtureBytes(name);
    return {
      from: ENVELOPES[name],
      rawSize: bytes.length,
      raw: new Response(bytes).body,
      forward: vi.fn().mockResolvedValue(undefined),
      setReject: vi.fn(),
    };
  }

  it('classifies from a stream, archives, and persists only the facts', async () => {
    const message = fakeMessage('scmu');
    const record = vi.fn().mockResolvedValue({ created: true });
    const r = await handleIncomingEmail(
      message,
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com', ARCHIVE_TO: 'me@example.com' },
      { store: { record } },
    );

    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(message.forward).toHaveBeenCalledWith('me@example.com');
    expect(r.archived).toBe(true);
    expect(r.stored).toEqual({ created: true });

    // Never hand the raw message to the store — it is full of PII.
    const recorded = record.mock.calls[0][0];
    expect(recorded.raw).toBeUndefined();
    expect(JSON.stringify(recorded)).not.toContain('BANK OF AMERICA');
    expect(JSON.stringify(recorded)).not.toContain('5200');
  });

  it('never SMTP-rejects, even an unrecognised sender', async () => {
    const message = fakeMessage('scmu');
    message.from = 'attacker@evil.example';
    const r = await handleIncomingEmail(message, { TRUSTED_AUTHSERV_IDS: 'mx.google.com' }, {});
    // Envelope alone does not decide the route; the header From still matches.
    expect(message.setReject).not.toHaveBeenCalled();
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
  });

  it('survives an archive-forward failure without losing the decision', async () => {
    const message = fakeMessage('scmu');
    message.forward = vi.fn().mockRejectedValue(new Error('relay down'));
    const r = await handleIncomingEmail(
      message,
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com', ARCHIVE_TO: 'me@example.com' },
      {},
    );
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
    expect(r.archived).toBe(false);
    expect(r.archiveError).toMatch(/relay down/);
  });

  it('ignores an oversized message without reading it', async () => {
    const message = fakeMessage('scmu');
    message.rawSize = MAX_RAW_BYTES + 1;
    const r = await handleIncomingEmail(message, { TRUSTED_AUTHSERV_IDS: 'mx.google.com' }, {});
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.reason).toBe('raw_too_large');
  });

  it('holds everything when TRUSTED_AUTHSERV_IDS is unset', async () => {
    const r = await handleIncomingEmail(fakeMessage('pge'), {}, {});
    expect(r.outcome).toBe(OUTCOMES.HELD);
    expect(r.reason).toBe('no_trusted_authserv_configured');
  });
});

describe('deployment smoke test: an ordinary personal email', () => {
  it('is ignored, but stays identifiable in the logs', async () => {
    // data/emails/test.eml is a plain Gmail message, not a biller receipt. The
    // correct outcome is `ignored` — and the log must still name the sender and
    // subject, otherwise a routing smoke test cannot distinguish "correctly
    // ignored" from "never arrived".
    const bytes = fixtureBytes('test');
    const message = {
      from: 'john.sender@gmail.com',
      rawSize: bytes.length,
      raw: new Response(bytes).body,
      forward: vi.fn().mockResolvedValue(undefined),
      setReject: vi.fn(),
    };
    const lines = [];
    const r = await handleIncomingEmail(
      message,
      { TRUSTED_AUTHSERV_IDS: 'mx.google.com', ARCHIVE_TO: 'me@example.com' },
      { log: (event, detail) => lines.push({ event, detail }) },
    );

    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.reason).toBe('no_matching_route');
    expect(r.facts).toBeNull();

    // Observable: the operator can see exactly what was received and refused.
    const entry = lines.find((l) => l.event === 'ingest');
    expect(entry.detail.from).toBe('john.sender@gmail.com');
    expect(entry.detail.subject).toBe('Test');
    expect(entry.detail.outcome).toBe('ignored');

    // Still archived, so nothing silently vanishes.
    expect(message.forward).toHaveBeenCalledWith('me@example.com');
    expect(r.archived).toBe(true);
  });

  it('parses its multipart/alternative UTF-8 body without throwing', () => {
    // Exercises the MIME path on a Gmail-generated message with quoted
    // boundaries and an RFC 2047 encoded To header.
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      envelopeFrom: 'john.sender@gmail.com',
      trustedAuthservIds: TRUSTED,
    });
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.source.subject).toBe('Test');
  });
});

describe('deployment is self-configuring', () => {
  it('reports the observed authserv-id even when nothing is trusted yet', () => {
    // Chicken-and-egg otherwise: you cannot set TRUSTED_AUTHSERV_IDS without
    // first seeing what your own MTA stamps.
    const r = classify('scmu', { trustedAuthservIds: [] });
    expect(r.outcome).toBe(OUTCOMES.HELD);
    expect(r.reason).toBe('no_trusted_authserv_configured');
    expect(r.dkim.authservId).toBe('mx.google.com');
    expect(r.dkim.passedDomains).toContain('mgi4.utilities.santacruzca.gov');
  });

  it('reports it when the stamping MTA is not the trusted one', () => {
    const r = classify('scmu', { trustedAuthservIds: ['mx.ourboundary.example'] });
    expect(r.reason).toBe('untrusted_authserv_id');
    expect(r.dkim.authservId).toBe('mx.google.com');
  });
});

describe('authserv-id is discoverable from ANY message', () => {
  it('reports it for mail that matches no route at all', () => {
    // The setup path depends on this: you cannot get route-matching mail until a
    // real biller sends one, and you need TRUSTED_AUTHSERV_IDS configured before
    // that to get a `trigger`. So an ordinary email must reveal the id.
    const r = classifyMessage({
      raw: fixtureBytes('test'),
      envelopeFrom: 'john.sender@gmail.com',
      trustedAuthservIds: [],
    });
    expect(r.outcome).toBe(OUTCOMES.IGNORED);
    expect(r.dkim.authservId).toBe('mx.google.com');
    // Explicitly NOT a trust verdict — there is no route to pin against.
    expect(r.dkim.verified).toBe(false);
    expect(r.dkim.reason).toBe('no_route_to_verify_against');
  });

  it('surfaces it through the handler log for ignored mail', async () => {
    const bytes = fixtureBytes('test');
    const lines = [];
    await handleIncomingEmail(
      {
        from: 'john.sender@gmail.com',
        rawSize: bytes.length,
        raw: new Response(bytes).body,
        forward: vi.fn().mockResolvedValue(undefined),
      },
      {},
      { log: (event, detail) => lines.push({ event, detail }) },
    );
    const entry = lines.find((l) => l.event === 'ingest');
    expect(entry.detail.observedAuthservId).toBe('mx.google.com');
  });
});
