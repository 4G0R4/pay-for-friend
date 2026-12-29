import { describe, it, expect } from 'vitest';
import { handleIncomingEmail } from '../src/ingest/handler.js';
import { classifyMessage, OUTCOMES } from '../src/ingest/classify.js';
import { QUOTE_STATUS } from '../src/settle/quote.js';
import { routesFor, routeById } from '../src/registry/routes.js';
import { fixtureText } from './helpers.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;

/**
 * Production configuration: Cloudflare's MX is what stamps the header we trust.
 */
const ENV = { TRUSTED_AUTHSERV_IDS: 'mx.cloudflare.net', NTFY_URL: 'https://ntfy.sh/t' };

/** The inbox the Gmail filter forwards FROM, i.e. where the biller writes. */
const INBOX = 'john.smith@gmail.com';
/** The routed address at our own zone. */
const ROUTED = 'bills@payforfriend.com';

/**
 * Rewrite a fixture into what Cloudflare receives after a Gmail filter
 * auto-forward.
 *
 * The three biller fixtures were saved at Gmail, straight from the biller: one
 * `Authentication-Results` (mx.google.com), `ARC-Seal: i=1`, no `X-Forwarded-*`.
 * An auto-forward adds a hop, so Cloudflare's own header goes on TOP and the
 * Gmail one sinks below it. The shape here is copied from the real
 * `gmail-forwarding.eml`, which did make that round trip.
 *
 * What Gmail's auto-forward preserves, and this reproduces:
 *   - `From`, unchanged. (The Forward BUTTON rewrites it; a filter does not.)
 *   - the biller's original `DKIM-Signature` headers, and therefore the body.
 *
 * What it changes, and this reproduces:
 *   - the envelope sender becomes the forwarding Gmail account, so the
 *     biller's bounce domain no longer appears in the envelope.
 *   - ARC headers accumulate, and Gmail adds `X-Forwarded-To/For`.
 *
 * @param {string} name fixture name
 * @param {{dkimPass?: boolean, signer: string}} opts
 */
function autoForwarded(name, { dkimPass = true, signer }) {
  const original = fixtureText(name);
  const verdict = dkimPass
    ? `dkim=pass header.d=${signer} header.s=sel1 header.b=AbCdEf01;\r\n\t` +
      'dkim=pass header.d=gmail.com header.s=20230601 header.b=ZzYyXx99;'
    : // A body or signed header altered in transit: the signature no longer
      // verifies, and nothing else may stand in for it.
      `dkim=fail header.d=${signer} reason="signature verification failed";\r\n\t` +
      'dkim=pass header.d=gmail.com header.s=20230601 header.b=ZzYyXx99;';

  const added = [
    `Delivered-To: ${ROUTED}`,
    'Authentication-Results: mx.cloudflare.net;',
    `\t${verdict}`,
    '\tdmarc=pass header.from=' + signer + ' policy.dmarc=reject;',
    // SPF fails for the biller's domain because Gmail is sending now. Expected,
    // and deliberately not consulted: only DKIM survives a forward.
    `\tspf=fail (mx.cloudflare.net: domain of ${INBOX} does not designate 209.85.220.41 as permitted sender) smtp.mailfrom=${INBOX};`,
    '\tarc=pass smtp.remote-ip="209.85.220.41"',
    'ARC-Seal: i=2; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=pass; b=Qq11',
    `X-Forwarded-To: ${ROUTED}`,
    `X-Forwarded-For: ${INBOX} ${ROUTED}`,
  ].join('\r\n');

  return `${added}\r\n${original}`;
}

/** Signing domain each biller actually uses, from its pinned route. */
const SIGNERS = {
  scmu: 'mgi4.utilities.santacruzca.gov',
  pge: 'billpay.pge.com',
  sunrun: 'email.sunrun.com',
};

function classify(name, opts = {}) {
  return classifyMessage({
    raw: autoForwarded(name, { signer: SIGNERS[name], ...opts }),
    // Gmail's auto-forward sends as the forwarding account.
    envelopeFrom: INBOX,
    envelopeTo: ROUTED,
    routes: routesFor({}),
    trustedAuthservIds: ['mx.cloudflare.net'],
  });
}

describe('a Gmail filter auto-forward still matches the biller', () => {
  it('matches on the preserved From header', () => {
    // The whole reason a filter works where the Forward button does not.
    for (const name of ['scmu', 'pge', 'sunrun']) {
      expect(classify(name).routeId, name).toBe(name);
    }
  });

  it('reads Cloudflare as the trusted authserv, not Gmail', () => {
    // After the extra hop, OUR MTA's header is topmost. Gmail's sinks below and
    // carries no weight, which is the point: a forwarder must not be able to
    // vouch for mail it did not authenticate.
    for (const name of ['scmu', 'pge', 'sunrun']) {
      const r = classify(name);
      expect(r.dkim.authservId, name).toBe('mx.cloudflare.net');
      expect(r.dkim.verified, name).toBe(true);
      expect(r.dkim.passedDomains, name).toContain(SIGNERS[name]);
    }
  });

  it('settles a confirmation receipt', () => {
    for (const name of ['scmu', 'pge']) {
      const r = classify(name);
      expect(r.outcome, name).toBe(OUTCOMES.TRIGGER);
      expect(r.dedupeKey, name).toBeTruthy();
    }
  });

  it('defers an advance notice, with its date intact', () => {
    const r = classify('sunrun');
    expect(r.outcome).toBe(OUTCOMES.EXPECTATION);
    expect(r.facts.scheduled_date).toBe('2026-12-01');
    expect(r.facts.total_charged_cents).toBe(25834);
  });

  it('keeps the inbox address among the recipients, which is how bills are found', () => {
    // The biller wrote to the Gmail inbox; the routed address is only the last
    // hop. Bills are keyed on what the BILLER addressed, so the original To
    // must survive the forward.
    for (const name of ['scmu', 'pge', 'sunrun']) {
      const r = classify(name);
      expect(r.source.recipients, name).toContain(INBOX);
      expect(r.source.recipients, name).toContain(ROUTED);
    }
  });

  it('is not mistaken for a manual forward', () => {
    for (const name of ['scmu', 'pge', 'sunrun']) {
      expect(String(classify(name).reason ?? ''), name).not.toContain('manual_forward');
    }
  });
});

describe('what the extra hop breaks, and why it does not matter', () => {
  it('loses the envelope domain match, which gates nothing', () => {
    // Gmail sends as itself, so the biller's bounce domain is gone from the
    // envelope. envelopeMatch is corroborating only — recorded, never decisive.
    for (const name of ['scmu', 'pge', 'sunrun']) {
      const r = classify(name);
      expect(r.envelopeMatch, name).toBe(false);
      expect(r.outcome, name).not.toBe(OUTCOMES.IGNORED);
    }
  });

  it('fails SPF for the biller, which is never consulted', () => {
    // SPF cannot survive a forward by design. Only DKIM can, which is why it is
    // the only mechanism this system reads.
    const r = classify('scmu');
    expect(r.outcome).toBe(OUTCOMES.TRIGGER);
  });

  it('ignores ARC entirely, even when it says arc=pass', () => {
    // ARC exists so a forwarder can assert "this was authentic when I got it".
    // Trusting it would let any forwarder authenticate anything, so the header
    // is never read — ARC-Authentication-Results is a different header name and
    // getAll() matches exactly.
    const raw = autoForwarded('scmu', { signer: SIGNERS.scmu, dkimPass: false }).replace(
      'Authentication-Results: mx.cloudflare.net;',
      'ARC-Authentication-Results: i=2; mx.cloudflare.net;\r\n\tdkim=pass header.d=mgi4.utilities.santacruzca.gov;\r\nAuthentication-Results: mx.cloudflare.net;',
    );
    const r = classifyMessage({
      raw,
      envelopeFrom: INBOX,
      envelopeTo: ROUTED,
      routes: routesFor({}),
      trustedAuthservIds: ['mx.cloudflare.net'],
    });
    // The ARC header claims a pass; the real one says fail. Fail wins.
    expect(r.outcome).toBe(OUTCOMES.HELD);
    expect(r.reason).toBe('no_dkim_pass_for_pinned_domain');
  });
});

describe('if Gmail ever breaks the signature, it fails CLOSED', () => {
  it('holds a receipt whose DKIM did not survive, instead of settling it', () => {
    // The one thing outside our control: a forward that re-encodes the body
    // invalidates the biller's signature. The result must be `held` — recorded
    // and notified, but never a payment request.
    for (const name of ['scmu', 'pge']) {
      const r = classify(name, { dkimPass: false });
      expect(r.outcome, name).toBe(OUTCOMES.HELD);
      expect(r.reason, name).toBe('no_dkim_pass_for_pinned_domain');
      expect(r.dedupeKey, name).toBeNull();
    }
  });

  it('reports the domains that DID pass, so the cause is diagnosable', () => {
    const r = classify('scmu', { dkimPass: false });
    // gmail.com passed (Gmail signed its own forward); the biller's did not.
    expect(r.dkim.passedDomains).toContain('gmail.com');
    expect(r.dkim.passedDomains).not.toContain(SIGNERS.scmu);
  });
});

describeSql('end to end on the auto-forward path', () => {
  async function run(name, { recipient = INBOX } = {}) {
    const db = memoryD1();
    seedBill(db, { id: `${name}-bill`, routeId: name, recipient, addresses: ADDRESSES });
    const sent = [];
    const raw = new TextEncoder().encode(autoForwarded(name, { signer: SIGNERS[name] }));
    const result = await handleIncomingEmail(
      { from: INBOX, to: ROUTED, raw, rawSize: raw.length, forward: async () => {} },
      ENV,
      {
        db,
        rate: { ok: true, usdPerBtc: 90000, source: 'coinbase', asOf: '2026-11-30T00:00:00.000Z' },
        fetchImpl: async (url, init) => (sent.push({ url, headers: init.headers, body: init.body }), { ok: true, status: 200 }),
      },
    );
    return { result, note: sent[0], db };
  }

  it('produces a payable request for a forwarded SCMU receipt', async () => {
    const { result, note } = await run('scmu');
    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.quote.status).toBe(QUOTE_STATUS.OK);
    expect(note.headers.Click).toBeUndefined();
    expect(note.headers.Actions).toMatch(/view, Pay invoice, bluewallet:bitcoin:bc1/);
  });

  it('books the deferred check for a forwarded Sunrun notice', async () => {
    const { result } = await run('sunrun');
    expect(result.outcome).toBe(OUTCOMES.EXPECTATION);
    expect(result.scheduledCheck).toMatchObject({ ok: true, scheduled: true, dueOn: '2026-12-01' });
  });

  it('matches a bill keyed on EITHER the inbox or the routed address', async () => {
    // Both are in the candidate list — the inbox from the biller's preserved
    // `To`, the routed address from the envelope — so a bill configured with
    // either one is found. Worth knowing, because on this path it is not
    // obvious which address "the recipient" means.
    for (const recipient of [INBOX, ROUTED]) {
      const { result } = await run('scmu', { recipient });
      expect(result.quote.status, recipient).toBe(QUOTE_STATUS.OK);
    }
  });

  it('finds no bill when the recipient matches neither', async () => {
    const { result, note } = await run('scmu', { recipient: 'someone.else@gmail.com' });
    expect(result.outcome).toBe(OUTCOMES.TRIGGER);
    expect(result.quote.status).toBe(QUOTE_STATUS.NO_BILL);
    expect(note.body).toContain('no bill configured');
  });

  it('records the full recipient list for diagnosis', async () => {
    const { result } = await run('scmu');
    expect(result.source.recipients).toContain(INBOX);
    expect(result.source.envelopeTo).toBe(ROUTED);
  });
});

describe('route metadata is consistent with being forwarded', () => {
  it('no route requires an envelope match to settle', () => {
    // envelope_domains is documentation plus corroboration. If anything ever
    // gated on it, every auto-forwarded receipt would be rejected.
    for (const route of routesFor({})) {
      expect(route.requires_envelope_match ?? false, route.id).toBe(false);
    }
  });

  it('every biller route pins a DKIM domain that survives a forward', () => {
    for (const name of ['scmu', 'pge', 'sunrun']) {
      expect(routeById(name).dkim_domains, name).toContain(SIGNERS[name]);
    }
  });
});
