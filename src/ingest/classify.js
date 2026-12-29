/**
 * ingest/classify — PURE. Decides what an inbound message is allowed to cause.
 *
 * Exactly one outcome, `trigger`, may lead to a payment request. Everything
 * uncertain lands in `held` or `needs_attention` for a human to look at.
 */
import { parseReceipt } from '../parse/index.js';
import { isForwardReason } from '../parse/forward.js';
import { ROUTES } from '../registry/routes.js';

export const OUTCOMES = Object.freeze({
  IGNORED: 'ignored', // sender not ours: no settlement, no trigger
  NEEDS_ATTENTION: 'needs_attention', // ours, but unparseable
  EXPECTATION: 'expectation', // advance notice; records intent only
  HELD: 'held', // completed but not safe to act on unattended
  TRIGGER: 'trigger', // completed, authenticated, dedupable
  // Not about money at all: an operational message needing a human to click
  // something, such as Gmail's forwarding confirmation. Can never settle.
  ACTION_REQUIRED: 'action_required',
  // The Worker itself failed on this message. Recorded, bannered on the
  // dashboard, and notified at moderate priority: knowing a parser crashed is
  // worth a buzz. NOT high priority, because the routed address is public and
  // mail that reliably breaks a parser would otherwise be a way for a stranger
  // to set off a phone at will.
  ERROR: 'error',
});

/**
 * Read DKIM verdicts out of ONE Authentication-Results header.
 *
 * Security note: an `Authentication-Results` header is only meaningful when our
 * own boundary MTA stamped it. A forwarded or attacker-authored message can
 * carry any AR header it likes, so we consider only the TOPMOST header and only
 * when its authserv-id matches one we were explicitly told to trust. No trusted
 * id configured => DKIM counts as unverified, and completed mail is held.
 *
 * @returns {{verified: boolean, authservId: string|null, passedDomains: string[], reason: string|null}}
 */
export function dkimVerdict(authResultsHeaders, route, trustedAuthservIds) {
  const trusted = (trustedAuthservIds || []).map((s) => s.toLowerCase().trim()).filter(Boolean);
  const headers = authResultsHeaders || [];
  if (!headers.length) {
    return { verified: false, authservId: null, passedDomains: [], reason: 'no_authentication_results' };
  }
  // Always OBSERVE the header before judging it. The authserv-id has to be
  // reportable even when it is not trusted, otherwise an operator configuring a
  // fresh deployment has no way to discover what their own MTA stamps.
  const top = headers[0];
  const authservId = (top.split(';')[0] || '').trim().toLowerCase();
  const passedDomains = [];
  const re = /dkim=(\w+)([^;]*)/gi;
  let m;
  while ((m = re.exec(top)) !== null) {
    if (m[1].toLowerCase() !== 'pass') continue;
    const dom = /header\.[id]=@?([A-Za-z0-9._-]+)/i.exec(m[2]);
    if (dom) passedDomains.push(dom[1].toLowerCase());
  }

  if (!trusted.length) {
    return { verified: false, authservId, passedDomains, reason: 'no_trusted_authserv_configured' };
  }
  if (!trusted.includes(authservId)) {
    return { verified: false, authservId, passedDomains, reason: 'untrusted_authserv_id' };
  }

  // A wildcard route cannot pin a signing domain, so any dkim=pass satisfies it.
  // The trusted-authserv check above still applies.
  const expected = (route.dkim_domains || []).map((d) => d.toLowerCase());
  const hit = route.dkim_any ? passedDomains[0] : passedDomains.find((d) => expected.includes(d));
  return {
    verified: Boolean(hit),
    authservId,
    passedDomains,
    reason: hit ? null : 'no_dkim_pass_for_pinned_domain',
  };
}

/**
 * Route-independent read of the topmost Authentication-Results header. Used for
 * messages that match no route, purely so the operator can see what their own
 * MTA stamps and configure TRUSTED_AUTHSERV_IDS from it.
 */
export function observeAuthResults(authResultsHeaders) {
  const headers = authResultsHeaders || [];
  if (!headers.length) return { authservId: null, passedDomains: [] };
  const top = headers[0];
  const authservId = (top.split(';')[0] || '').trim().toLowerCase() || null;
  const passedDomains = [];
  const re = /dkim=(\w+)([^;]*)/gi;
  let m;
  while ((m = re.exec(top)) !== null) {
    if (m[1].toLowerCase() !== 'pass') continue;
    const dom = /header\.[id]=@?([A-Za-z0-9._-]+)/i.exec(m[2]);
    if (dom) passedDomains.push(dom[1].toLowerCase());
  }
  return { authservId, passedDomains };
}

/**
 * Composite dedupe key. NOT the confirmation id alone: PG&E's is six digits
 * (e.g. 101112) and will collide across months.
 */
export function dedupeKeyFor(facts) {
  if (!facts || facts.status !== 'completed' || !facts.confirmation_id) return null;
  return [facts.biller_id, facts.confirmation_id, facts.payment_date, facts.total_charged_cents].join(':');
}

/**
 * @param {{raw: Uint8Array|string, envelopeFrom?: string|null, envelopeTo?: string|null,
 *          routes?: object[], trustedAuthservIds?: string[]}} input
 */
export function classifyMessage({
  raw,
  envelopeFrom = null,
  envelopeTo = null,
  routes = ROUTES,
  trustedAuthservIds = [],
}) {
  const parsed = parseReceipt({ raw, envelopeFrom, envelopeTo, routes });

  if (!parsed.ok) {
    // A manual forward is classified `ignored`, like any unpinned sender: the
    // message genuinely is from the forwarder, not the biller, and nothing in
    // it can be authenticated. Keeping it silent also matters because the
    // routed address is public — a notification here would let anyone buzz the
    // operator's phone by forwarding junk. The dashboard row carries the
    // reason, which names the biller that was forwarded.
    const outcome =
      parsed.reason === 'no_matching_route' ||
      isForwardReason(parsed.reason) ||
      // A parser said this is simply not the kind of mail it reads — an autopay
      // schedule rather than a receipt, say. Recorded like any other message,
      // but silent: a biller sends plenty of mail that is not a payment, and
      // notifying on all of it would make the notifications worthless.
      parsed.ignore === true
        ? OUTCOMES.IGNORED
        : OUTCOMES.NEEDS_ATTENTION;
    const observed = observeAuthResults(parsed.authenticationResults);
    return {
      outcome,
      reason: parsed.reason,
      facts: null,
      dedupeKey: null,
      // Not a trust verdict — there is no route to pin against. Reported only so
      // the authserv-id is discoverable from any inbound message.
      dkim: { verified: false, ...observed, reason: 'no_route_to_verify_against' },
      routeId: parsed.route || null,
      // Everything observable about the message, even when it matched nothing.
      source: {
        headerFrom: parsed.headerFrom ?? null,
        envelopeFrom: parsed.envelopeFrom ?? envelopeFrom,
        envelopeTo: parsed.envelopeTo ?? envelopeTo,
        recipients: parsed.recipients ?? [],
        messageId: parsed.messageId ?? null,
        subject: parsed.subject ?? null,
      },
    };
  }

  const { facts, source, match } = parsed;
  const route = routes.find((r) => r.id === facts.biller_id);
  const dkim = dkimVerdict(source.authenticationResults, route, trustedAuthservIds);
  const base = { facts, source, routeId: facts.biller_id, dkim, envelopeMatch: match.envelopeMatch };

  // A verification message carries no amount, so none of the settlement gates
  // below apply to it. DKIM still does, and strictly: this outcome puts a link
  // from an email body in front of a human as something to tap, so an
  // unauthenticated one must never get that far.
  if (route?.email_kind === 'verification') {
    if (!dkim.verified) {
      return { ...base, outcome: OUTCOMES.HELD, reason: dkim.reason || 'dkim_unverified', dedupeKey: null };
    }
    return { ...base, outcome: OUTCOMES.ACTION_REQUIRED, reason: facts.action, dedupeKey: null };
  }

  // An advance notice records intent and nothing else. Settling on one would
  // send bitcoin before the ACH clears, and ACH can still fail.
  if (facts.status === 'scheduled') {
    return { ...base, outcome: OUTCOMES.EXPECTATION, reason: 'advance_notice', dedupeKey: null };
  }

  if (!dkim.verified) {
    return { ...base, outcome: OUTCOMES.HELD, reason: dkim.reason || 'dkim_unverified', dedupeKey: null };
  }
  if (route?.notice_only) {
    return { ...base, outcome: OUTCOMES.HELD, reason: 'route_is_notice_only', dedupeKey: null };
  }

  const dedupeKey = dedupeKeyFor(facts);
  if (!dedupeKey) {
    // Without a confirmation id there is no way to recognise a replay, so this
    // can never be allowed to fire unattended.
    return { ...base, outcome: OUTCOMES.HELD, reason: 'no_confirmation_id_not_dedupable', dedupeKey: null };
  }

  return { ...base, outcome: OUTCOMES.TRIGGER, reason: null, dedupeKey };
}
