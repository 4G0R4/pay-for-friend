/**
 * parse — the dispatcher. Pure: bytes in, ReceiptFacts or a refusal out.
 *
 * Fails CLOSED everywhere. A wrong number here becomes a wrong amount of
 * bitcoin, so every uncertain path returns { ok: false, reason } and the caller
 * routes it to needs_attention instead of guessing.
 */
import { parseEml, leaves, partOfType } from './mime.js';
import { htmlToLines, textToLines } from './html.js';
import { addressOf, domainOf, recipientCandidates } from './fields.js';
import { detectForwardedMessage, forwardReason } from './forward.js';
import { PARSERS } from './billers/index.js';
import { ROUTES } from '../registry/routes.js';

/** $100,000 — absurd for a household bill; anything above is a bug or an attack. */
export const SANITY_MAX_CENTS = 10_000_000;

const DEFAULT_PREFERENCE = ['text/plain', 'text/html'];

function fail(reason, extra = {}) {
  return { ok: false, reason, ...extra };
}

/**
 * Match a message to a route on its pinned sender identity.
 * @returns {{route: object|null, headerFromMatch: boolean, envelopeMatch: boolean}}
 */
export function matchRoute({ headerFrom, envelopeFrom }, routes = ROUTES) {
  const hAddr = (headerFrom || '').toLowerCase();
  const hDom = domainOf(hAddr);
  const eDom = domainOf((envelopeFrom || '').toLowerCase());

  // Specific senders are always tried before any wildcard route, so a
  // `from_any` diagnostic route can never shadow a real biller.
  const ordered = [...routes.filter((r) => !r.from_any), ...routes.filter((r) => r.from_any)];

  for (const route of ordered) {
    const addrHit = route.from_addresses?.some((a) => a.toLowerCase() === hAddr);
    const domHit = hDom && route.from_domains?.some((d) => d.toLowerCase() === hDom);
    if (!addrHit && !domHit && !route.from_any) continue;
    return {
      route,
      headerFromMatch: Boolean(addrHit || domHit || route.from_any),
      envelopeMatch: Boolean(eDom && route.envelope_domains?.some((d) => d.toLowerCase() === eDom)),
    };
  }
  return { route: null, headerFromMatch: false, envelopeMatch: false };
}

/** Pick the most parseable body part and render it to lines. */
function bodyLines(root, preference = DEFAULT_PREFERENCE, opts = {}) {
  for (const type of preference) {
    const part = partOfType(root, type);
    if (!part || !part.text) continue;
    const lines = type === 'text/html' ? htmlToLines(part.text) : textToLines(part.text, opts);
    if (lines.length) return { lines, usedPart: type };
  }
  // Last resort: any leaf with text at all.
  const any = leaves(root).find((l) => l.text && l.text.trim());
  if (!any) return { lines: [], usedPart: null };
  const lines =
    any.contentType === 'text/html' ? htmlToLines(any.text) : textToLines(any.text, opts);
  return { lines, usedPart: any.contentType };
}

/**
 * A verification email carries no money, so the receipt validator does not
 * apply. What it must carry is a link that is safe to put in front of a human.
 *
 * The host allowlist is the whole point. This URL comes out of an email body,
 * and it becomes a TAPPABLE LINK in a notification titled "Confirm" — which is
 * the ideal shape for a phishing payload. Sender pinning and DKIM already make
 * a spoofed message hard; this makes a link to anywhere but the pinned hosts
 * impossible, even from a genuine sender whose template changed.
 */
function validateVerification(facts, route) {
  if (typeof facts.action !== 'string' || !facts.action) return 'verification_action_missing';
  if (typeof facts.confirm_url !== 'string' || !facts.confirm_url) return 'confirm_url_missing';

  let url;
  try {
    url = new URL(facts.confirm_url);
  } catch {
    return 'confirm_url_unparseable';
  }
  if (url.protocol !== 'https:') return 'confirm_url_not_https';
  const allowed = route.confirm_url_hosts || [];
  if (!allowed.includes(url.hostname.toLowerCase())) return 'confirm_url_host_not_allowed';
  // A URL with credentials or a non-default port is not a shape Google uses and
  // is a classic way to make a hostile URL look legitimate.
  if (url.username || url.password || url.port) return 'confirm_url_suspicious';
  return null;
}

function validate(facts) {
  if (facts.status !== 'completed' && facts.status !== 'scheduled') {
    return 'invalid_status';
  }
  const t = facts.total_charged_cents;
  if (!Number.isSafeInteger(t) || t <= 0) return 'invalid_total';
  if (t > SANITY_MAX_CENTS) return 'total_exceeds_sanity_ceiling';
  if (facts.fee_cents != null) {
    if (!Number.isSafeInteger(facts.fee_cents) || facts.fee_cents < 0) return 'invalid_fee';
    if (facts.fee_cents > t) return 'fee_exceeds_total';
  }
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (facts.status === 'completed' && !iso.test(facts.payment_date || '')) {
    return 'missing_payment_date';
  }
  if (facts.status === 'scheduled' && !iso.test(facts.scheduled_date || '')) {
    return 'missing_scheduled_date';
  }
  if (facts.confirmation_id != null && String(facts.confirmation_id).trim() === '') {
    return 'empty_confirmation_id';
  }
  return null;
}

/**
 * @param {{raw: Uint8Array|string, envelopeFrom?: string, routes?: object[], parsers?: object}} input
 */
export function parseReceipt({ raw, envelopeFrom = null, envelopeTo = null, routes = ROUTES, parsers = PARSERS }) {
  let parsed;
  try {
    parsed = parseEml(raw);
  } catch (err) {
    // Nothing is readable here, not even a From header — the bytes did not
    // parse. The caller still records the envelope it was handed.
    return fail('mime_parse_failed', { detail: String(err && err.message) });
  }
  const { headers, root } = parsed;
  const headerFrom = addressOf(headers.get('from'));
  const subject = headers.get('subject');
  const messageId = (headers.get('message-id') || '').trim().replace(/^<|>$/g, '') || null;

  // Carried on the FAILURE path too, so an operator can discover their own
  // authserv-id from any message at all — including mail that matches no route.
  // Without this, configuring TRUSTED_AUTHSERV_IDS would require a receipt that
  // already matches a route, which is the very thing the config enables.
  const authenticationResults = headers.getAll('authentication-results');

  // Who the biller addressed this to. Identifies WHICH bill the receipt belongs
  // to, since one biller template can serve several people.
  const recipients = recipientCandidates(headers, envelopeTo);

  // Attached to EVERY return, success or failure. Mail that matches nothing is
  // the mail you most need to diagnose — without the sender, the address it was
  // delivered to and a Message-ID to find it in the archive inbox, an `ignored`
  // row is indistinguishable from mail that never arrived.
  const observed = { headerFrom, envelopeFrom, envelopeTo, recipients, messageId, subject, authenticationResults };

  const { route, envelopeMatch } = matchRoute({ headerFrom, envelopeFrom }, routes);

  // A manual forward is checked BEFORE anything claims the message, and only
  // when no pinned biller matched on its own From — which is always the case
  // for one, since the Forward button rewrites that header.
  //
  // Without this, a forwarded Sunrun notice falls through to the wildcard
  // diagnostic route (correctly matched last, see matchRoute) and is reported
  // as `test` / `status_undetermined`: true, useless, and it names the wrong
  // biller. The real answer is "this was forwarded by hand, which strips the
  // sender and breaks DKIM".
  if (!route || route.from_any) {
    const probe = bodyLines(root, DEFAULT_PREFERENCE, { keepUrls: false });
    const forwarded = detectForwardedMessage(probe.lines);
    if (forwarded) {
      return fail(forwardReason(forwarded), {
        ...observed,
        forwarded,
        // Never attributed to the wildcard route: it did not send this and
        // cannot parse it.
        route: null,
      });
    }
  }

  if (!route) return fail('no_matching_route', observed);

  const parser = parsers[route.parser_id];
  if (!parser) return fail('no_parser_for_route', { ...observed, route: route.id });

  const { lines, usedPart } = bodyLines(root, route.prefer_parts || DEFAULT_PREFERENCE, {
    keepUrls: Boolean(route.keep_urls),
  });
  if (!lines.length) return fail('empty_body', { ...observed, route: route.id });
  const text = lines.join(' \n ');

  let result;
  try {
    result = parser.parse({ lines, text, headers, root, route });
  } catch (err) {
    return fail('parser_threw', { ...observed, route: route.id, detail: String(err && err.message) });
  }
  if (!result || !result.ok) {
    // A parser may distinguish "this is not the kind of mail I read" from "this
    // should have parsed and did not". The first is ordinary traffic from a
    // pinned biller — a receipt is only one of the things a utility emails —
    // and is reported as ignorable so it stays silent. The second must stay
    // loud, or a template change silently swallows real payments.
    return fail(result?.reason || 'parser_refused', {
      ...observed,
      route: route.id,
      ignore: result?.ignore === true,
    });
  }

  const facts = { biller_id: route.id, ...result.facts };
  const invalid =
    route.email_kind === 'verification'
      ? validateVerification(facts, route)
      : validate(facts);
  if (invalid) return fail(invalid, { ...observed, route: route.id, facts });

  return {
    ok: true,
    facts,
    source: {
      headerFrom,
      envelopeFrom,
      envelopeTo,
      recipients,
      messageId,
      subject,
      messageDate: headers.get('date'),
      usedPart,
      // Passed through so ingest can judge authentication without re-parsing.
      // ORDER MATTERS: index 0 is the topmost header, i.e. the one stamped last
      // by our own receiving MTA.
      authenticationResults,
    },
    match: { routeId: route.id, envelopeMatch },
  };
}
