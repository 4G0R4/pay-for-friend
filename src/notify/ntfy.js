/**
 * notify — ntfy adapter.
 *
 * Fires for EVERY delivered message, by explicit request: the operator wants to
 * see everything that reaches the routed address, not only what a biller
 * template recognised.
 *
 * That address is public, so anyone who learns it can make this phone buzz.
 * The defence is priority rather than silence — unmatched mail is published at
 * ntfy priority 1, which delivers without sound or vibration, so a flood is
 * something to scroll past rather than something that wakes anyone.
 *
 * Payload construction is pure (`buildNotification`); only `sendNotification`
 * touches the network, and a failure there can never break ingestion.
 */
import { OUTCOMES } from '../ingest/classify.js';
import { routeById, routesFor } from '../registry/routes.js';
import { QUOTE_STATUS } from '../settle/quote.js';
import { formatBtc, formatSats } from '../settle/bip21.js';

/** 69711 -> "697.11" */
export function formatCents(cents) {
  if (!Number.isFinite(cents)) return null;
  const neg = cents < 0;
  const abs = Math.abs(Math.trunc(cents));
  return `${neg ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * Strip a value to printable ASCII on one line.
 *
 * HTTP header values are attacker-reachable here — a confirmation id comes from
 * the email itself — so CR/LF must go or the header could be split.
 */
export function headerSafe(value, max = 120) {
  return String(value ?? '')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Blue Wallet's private URL scheme, placed in front of the BIP-21 URI so that
 * tapping a notification opens Blue Wallet and nothing else.
 *
 * Why a wallet-specific scheme rather than plain `bitcoin:`
 * ---------------------------------------------------------
 * On iOS, when several installed apps register the `bitcoin:` scheme, Apple's
 * documented behaviour is that which one launches is UNDEFINED. There is no
 * chooser dialog, as there is on Android, and no user-facing setting to correct
 * it — only Universal Links have defined ownership, and a wallet cannot use one
 * for `bitcoin:`. A private scheme is claimed by exactly one app, so this makes
 * the target deterministic.
 *
 * It matters more than a cosmetic annoyance would: a tap landing in an ecash or
 * custodial app sends through a different mechanism (a Fedimint peg-out, say)
 * with its own fees and confirmation model, not a plain on-chain spend.
 *
 * Measured on iOS, 2026-11-30: `bluewallet:bitcoin:…` opens Blue Wallet;
 * unprefixed `bitcoin:…` opened Fedi on the same device, with Blue Wallet also
 * installed.
 *
 * Deliberately a constant, not configuration. An env var would default to empty
 * on a fresh deployment, which is the behaviour we just established is wrong.
 * Supporting other wallets means making this configurable, which is a small
 * change when a second wallet actually needs it — `blue:` is Blue Wallet's
 * legacy alias, and `muun:`, `zeusln:` and `phoenix:` are the equivalents
 * elsewhere.
 */
export const WALLET_SCHEME = Object.freeze({
  onchain: 'bluewallet:',
  lightning: 'strike:',
});

/**
 * The tappable, app-specific form of a payment URI.
 *
 * On-chain keeps the whole BIP-21 URI after the scheme (`bluewallet:bitcoin:bc1…`),
 * which is the form measured to work on iOS.
 *
 * Lightning goes to Strike, which takes the BARE BOLT11 invoice — `strike:lnbc1…`,
 * with no `lightning:` in between. That is the documented deep-link format, and
 * it is why this is a function rather than one string prefix.
 *
 * Returns null for an unknown rail rather than guessing a scheme: a URI that
 * opens the wrong app is worse than a button that is not offered.
 */
export function walletUri(rail, uri) {
  const raw = String(uri || '').trim();
  if (!raw) return null;
  if (rail === 'lightning') return `strike:${raw.replace(/^lightning:/i, '')}`;
  if (rail === 'onchain' || rail == null) return `bluewallet:${raw}`;
  return null;
}

/**
 * Gate for a URI that is about to become a header value.
 *
 * Deliberately NOT headerSafe(): that substitutes characters and truncates,
 * either of which would silently alter a bitcoin address — or mangle a BOLT11
 * invoice, which is why the cap is generous enough to hold one. A URI is used
 * verbatim or not at all.
 */
export function headerSafeUri(uri, max = 2200) {
  const s = String(uri ?? '');
  if (!s || s.length > max) return null;
  return /^[\x21-\x7e]+$/.test(s) ? s : null;
}

/**
 * Why there is no payment request. The btc_payer reads this on their phone, so
 * each line names the fix rather than the internal condition.
 */
const QUOTE_EXPLANATION = {
  [QUOTE_STATUS.NO_DB]: 'no D1 binding - bills and addresses are unreachable',
  [QUOTE_STATUS.NO_BILL]: 'no bill configured for this biller + recipient address',
  [QUOTE_STATUS.AMBIGUOUS_BILL]: 'receipt matches two bills - cannot tell which',
  [QUOTE_STATUS.NO_RECIPIENT]: 'no recipient address on the message',
  [QUOTE_STATUS.NO_AMOUNT]: 'no amount in the receipt',
  [QUOTE_STATUS.NO_RATE]: 'BTC/USD rate unavailable',
  [QUOTE_STATUS.BELOW_MIN]: 'amount below MIN_SETTLEMENT_SATS (dust)',
  [QUOTE_STATUS.OVER_MAX]: 'amount above MAX_SETTLEMENT_SATS - check the rate',
  [QUOTE_STATUS.LIST_EXHAUSTED]:
    'NO ADDRESSES LEFT - the proxy_payer must generate more before this bill can settle',
  [QUOTE_STATUS.BAD_ADDRESS]: 'address failed its checksum - do NOT pay',
  [QUOTE_STATUS.ALLOCATION_FAILED]: 'could not allocate an address',
  [QUOTE_STATUS.BAD_URI]: 'could not build a payment URI',
  [QUOTE_STATUS.NO_INVOICE]: 'could not get a Lightning invoice from the provider',
};

const PRESENTATION = {
  [OUTCOMES.TRIGGER]: { prefix: '', tags: 'moneybag', priority: 4 },
  [OUTCOMES.ACTION_REQUIRED]: { prefix: 'Confirm', tags: 'envelope,link', priority: 4 },
  [OUTCOMES.HELD]: { prefix: 'HELD', tags: 'warning', priority: 4 },
  [OUTCOMES.NEEDS_ATTENTION]: { prefix: 'Needs attention', tags: 'rotating_light', priority: 3 },
  [OUTCOMES.EXPECTATION]: { prefix: 'Scheduled', tags: 'calendar', priority: 2 },
  // Mail no template claimed. Priority 1 is ntfy's minimum: delivered, listed,
  // but silent on the device. See the module header for why that matters.
  [OUTCOMES.IGNORED]: { prefix: "Didn't match", tags: 'grey_question', priority: 1 },
  // A crash on one message. Louder than unmatched mail because it means this
  // Worker is broken, not that someone sent us junk — but NOT priority 4: if
  // crafted mail can reliably break a parser, this is reachable by a stranger.
  [OUTCOMES.ERROR]: { prefix: 'Worker error', tags: 'bangbang', priority: 3 },
};

/**
 * A quote that refuses, or one that just spent the last address, is more urgent
 * than a routine trigger: both need a human to do something before the next
 * bill arrives.
 */
function notificationTags(presentation, quote) {
  if (!quote) return presentation.tags;
  if (quote.status === QUOTE_STATUS.OK) {
    return quote.isLast ? `${presentation.tags},satellite,warning` : `${presentation.tags},satellite`;
  }
  if (quote.status === QUOTE_STATUS.NOT_A_TRIGGER) return presentation.tags;
  return `${presentation.tags},rotating_light`;
}

function notificationPriority(presentation, quote) {
  if (!quote || quote.status === QUOTE_STATUS.NOT_A_TRIGGER) return presentation.priority;
  if (quote.status === QUOTE_STATUS.OK && !quote.isLast) return presentation.priority;
  // 5 is ntfy's max: bypasses Do Not Disturb on both mobile clients.
  return 5;
}

/** Best available identity for a sender we could not attribute to a biller. */
function unmatchedFrom(result) {
  const s = result?.source || {};
  return headerSafe(s.headerFrom || s.envelopeFrom || 'unknown sender', 60);
}

/**
 * Body for mail that matched no template, or that this Worker failed on.
 *
 * Carries the four things needed to tell "a template is missing" from "this was
 * never ours": who sent it, where it was delivered, what it said it was, and
 * why it did not match. For an `error` outcome the reason IS the error — the
 * handler stores `handler_threw:<message>` there, and it is the only account of
 * what broke that ever reaches a phone.
 */
export function unmatchedLines(result = {}) {
  const s = result.source || {};
  const isError = result.outcome === OUTCOMES.ERROR;
  const lines = [
    isError ? 'The worker failed on this message.' : "Didn't match any biller template.",
    '',
    `From: ${headerSafe(s.headerFrom || s.envelopeFrom || 'unknown', 120)}`,
  ];
  if (s.envelopeFrom && s.envelopeFrom !== s.headerFrom) {
    lines.push(`Envelope: ${headerSafe(s.envelopeFrom, 120)}`);
  }
  if (s.envelopeTo) lines.push(`To: ${headerSafe(s.envelopeTo, 120)}`);
  if (s.subject) lines.push(`Subject: ${headerSafe(s.subject, 160)}`);
  lines.push(`${isError ? 'Error' : 'Reason'}: ${headerSafe(result.reason || 'unknown', 200)}`);
  if (!isError) {
    lines.push('', 'No payment request, and nothing recorded against a bill.');
  }
  return lines;
}

/**
 * A verification that needs a tap.
 *
 * Says who asked and where mail would go, because "confirm forwarding" means
 * nothing without them, and an unexpected requester is the one signal that
 * something is wrong. Also says that ignoring it is safe — Gmail starts
 * forwarding only on confirmation, so no action is a valid answer.
 */
export function verificationLines(facts = {}) {
  return [
    `${facts.requester || 'someone'} asked Gmail to forward mail to`,
    `${facts.target || 'this address'}.`,
    '',
    'Tap this notification to confirm. Nothing is forwarded until you do.',
    'If you did not set this up, ignore it - no action is needed.',
    '',
    String(facts.confirm_url || ''),
  ];
}

/**
 * Public URL of the mark-paid page for a settlement, or null.
 *
 * Returns null when PUBLIC_BASE_URL is unset, so a deployment without one
 * carries no link at all rather than a broken one. Also null for a non-https
 * base: the URL holds a capability token and must not travel in the clear.
 */
export function paidUrl(env = {}, settlement = null) {
  const base = String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base || !settlement?.token) return null;
  if (!/^https:\/\//i.test(base)) return null;
  return headerSafeUri(`${base}/paid/${encodeURIComponent(settlement.token)}`);
}

/**
 * ntfy action buttons.
 *
 * A `view` action is the only way to offer a SECOND tappable target: Click is
 * already the wallet URI. Support for action buttons differs between the ntfy
 * clients, which is why the same URL is also written into the body as text —
 * the body always works.
 */
function actionsHeader(url) {
  if (!url) return null;
  // Commas and semicolons separate ntfy's action syntax, so a URL containing
  // either would corrupt the header. Ours cannot — the token is base64url and
  // the path is fixed — but assert it rather than assume.
  if (/[,;]/.test(url)) return null;
  return `view, Mark paid, ${url}, clear=true`;
}

/** A value safe to place inside ntfy's comma/semicolon-delimited action syntax. */
function actionSafe(value) {
  const s = String(value || '').trim();
  return s && !/[,;]/.test(s) ? s : null;
}

/**
 * The two buttons on a payment request.
 *
 *   Pay invoice — `view` on the app-prefixed URI, which opens one wallet.
 *   Mark paid   — `view` on the capability URL, and the only one that clears
 *                 the notification: paying is not the same as recording it.
 *
 * `Click` is deliberately NOT set alongside them: with a click target the whole
 * notification is tappable, and on a phone an accidental brush of the body
 * launches a wallet with a payment prefilled. Buttons are explicit.
 *
 * WHY THERE IS NO COPY BUTTON. ntfy has a `copy` action that would put the bare
 * URI on the clipboard with no server involved, and it worked in the web and
 * Android clients — but ntfy's iOS client declares
 * `supportedActions = ["view", "http"]` (ntfy-ios Utils/Actions.swift) and
 * FILTERS the rest out before the UI sees them, so on iOS it drew nothing at
 * all. A button that silently does nothing on the one client that matters here
 * is worse than no button, so there are two, and the bare URI in the body is
 * the way to copy on any client.
 */
function paymentActions({ appUri, paid }) {
  const parts = [];
  const app = actionSafe(appUri);
  const mark = actionSafe(paid);
  if (app) parts.push(`view, Pay invoice, ${app}`);
  if (mark) parts.push(`view, Mark paid, ${mark}, clear=true`);
  return parts.length ? parts.join('; ') : null;
}

/** `Bill: <id>` for the top of a body, or nothing when it is not attributed. */
function billLine(billId) {
  const id = headerSafe(billId, 80);
  return id ? [`Bill: ${id}`] : [];
}

/**
 * Where the money goes, phrased for the rail.
 *
 * On-chain shows the address and its position in the bill's list, because the
 * list is a consumable worth tracking. Lightning shows the Lightning Address,
 * which is one reusable identifier — there is no position and nothing is spent.
 */
function destinationLine(rail, address, position) {
  if (rail === 'lightning') return `To ${address} (Lightning)`;
  return `To ${address}${position ? `  [#${position}]` : ''}`;
}

/**
 * `Rate: $61,500/BTC (Coinbase)`.
 *
 * Whole dollars, because the cents in a BTC/USD quote are noise at this scale
 * and the sats figure above is the authoritative number either way. The source
 * is named because whoever supplies the rate decides how much bitcoin is being
 * asked for; its timestamp lives on the audit row, and on a reminder the
 * quote's age gets a line of its own.
 */
function rateLine(rate) {
  const usd = Number(rate?.usdPerBtc);
  if (!Number.isFinite(usd)) return 'Rate: unavailable';
  const src = String(rate?.source || '').trim();
  const name = src ? src[0].toUpperCase() + src.slice(1) : '';
  const figure = usd.toLocaleString('en-US', { maximumFractionDigits: 0 });
  return `Rate: $${figure}/BTC${name ? ` (${name})` : ''}`;
}

/**
 * The payment request itself, shared by the on-arrival notification and the
 * cron's deferred one. Identical in both so there is one format to learn.
 */
export function paymentRequestLines(quote) {
  const lines = [
    `Send ${quote.btc} BTC (${quote.satsDisplay} sats)`,
    destinationLine(quote.rail, quote.address, quote.addressPosition),
    rateLine(quote.rate),
    `Spread ${(quote.policy.spreadBps / 100).toFixed(2)}% in ${quote.policy.spreadFavours}'s favour`,
  ];
  // A replay re-presents the SAME address rather than a new one. Say so, or a
  // second notification for one bill reads as a second bill to pay.
  if (quote.replay) lines.push('(repeat - same address as before, pay once)');
  lines.push(quote.uri);

  if (quote.rail === 'lightning') {
    // An invoice expires, so the figure is what is agreed and the link is
    // merely today's encoding of it. Saying so stops a stale tap looking like
    // a wrong amount.
    lines.push('(Lightning invoice — expires; a fresh one comes with each reminder)');
  }

  // The address list is a consumable, and running out silently would mean the
  // next bill cannot settle at all. Warn on the way past the last one.
  if (quote.isLast) {
    lines.push('');
    lines.push('*** THAT WAS THE LAST ADDRESS ***');
    lines.push('Generate new addresses and load them before the next bill arrives.');
  } else if (quote.remaining != null) {
    lines.push(`${quote.remaining} address${quote.remaining === 1 ? '' : 'es'} left`);
  }
  return lines;
}

/**
 * Why there is no payment request. Silence here is indistinguishable from a
 * broken notifier, and the btc_payer would be left waiting for a request that
 * is never coming.
 */
export function refusalLines(quote) {
  const lines = [`NO payment request: ${QUOTE_EXPLANATION[quote.status] || quote.status}`];
  if (quote.sats != null) lines.push(`Would have been ${quote.satsDisplay} sats`);
  return lines;
}

/**
 * The deferred payment request, published by the cron on the day after an
 * advance-notice biller said it would charge.
 *
 * The wording is the load-bearing part. This notification carries a working
 * payment URI for a charge NOBODY HAS CONFIRMED HAPPENED — the biller sends
 * nothing when the ACH lands, which is the whole reason this path exists. The
 * btc_payer must look in the biller's portal first. So the instruction comes
 * BEFORE the amount and the link, and the title says CONFIRM FIRST rather than
 * leading with the sats.
 *
 * It fires on the stated date, so "not there yet" is an ordinary answer rather
 * than a problem: the request repeats daily until marked paid, which is said
 * explicitly so nobody feels pushed into paying against an unposted charge.
 *
 * @param {{check: object, quote: object|null, route: object|null, env: object}} input
 */
export function buildDueCheckNotification({ check, quote = null, route = null, env = {}, settlement = null }) {
  const url = (env.NTFY_URL || '').trim();
  if (!url) return null;

  const provider = route?.name || check.route_id || 'unknown biller';
  const amount = formatCents(check.cents);
  const where = route?.verify_at || "the biller's own portal";

  const titleParts = ['CONFIRM FIRST', provider, amount ? `$${amount}` : null].filter(Boolean);
  if (quote?.status === QUOTE_STATUS.OK) titleParts.push(`then pay ${quote.satsDisplay} sats`);
  else titleParts.push('NO REQUEST');

  const lines = [
    ...billLine(check.bill_id),
    `${provider} said it would withdraw $${amount} on ${check.scheduled_date}.`,
    '',
    `1. CHECK: ${where}`,
    '2. Only pay if the payment shows as received or posted.',
    '3. Not there yet? Do NOT pay. An ACH can post later in the day, and this',
    '   will be asked again tomorrow, every day, until you mark it paid.',
    '',
    `This biller sends no receipt when the charge lands, so nothing here can`,
    `confirm it for you. ACH can also reverse for up to`,
    `${route?.reversal_exposure_days ?? 60} days after it posts.`,
  ];

  if (quote?.status === QUOTE_STATUS.OK) {
    lines.push('', ...paymentRequestLines(quote));
  } else if (quote) {
    lines.push('', ...refusalLines(quote));
  }

  const ok = quote?.status === QUOTE_STATUS.OK;

  return {
    url,
    title: headerSafe(titleParts.join(' - ')),
    body: lines.join('\n'),
    // No tags on a payment request: ntfy renders tags that match emoji short
    // codes as emoji in FRONT OF THE TITLE, which is noise on a lock screen.
    tags: ok ? null : 'hourglass,rotating_light',
    // Max priority either way: it is an action item with a deadline, and a
    // refusal needs fixing before the next bill.
    priority: 5,
    // No click target. See paymentActions().
    click: null,
    actions: ok
      ? paymentActions({
          appUri: headerSafeUri(walletUri(quote.rail, quote.uri)),

          paid: paidUrl(env, settlement),
        })
      : null,
    token: (env.NTFY_TOKEN || '').trim() || null,
  };
}

/**
 * A daily reminder for a payment request that has not been marked paid.
 *
 * Re-sends the ORIGINAL request verbatim — same address, same sats, same URI.
 * A reminder is a reminder of a request already made, not a new quote at
 * today's price: re-pricing daily would change what is owed every morning and
 * leave no agreed figure. The quote's age is stated so a stale one is obvious.
 *
 * @param {{settlement: object, route: object|null, env: object, today?: string}} input
 */
export function buildReminderNotification({ settlement, route = null, env = {}, today = null }) {
  const url = (env.NTFY_URL || '').trim();
  if (!url || !settlement) return null;

  const provider = route?.name || settlement.route_id || 'unknown biller';
  const amount = formatCents(settlement.cents);
  const nth = Number(settlement.reminders || 0) + 1;
  const days = daysBetween(settlement.created_at, today);

  const lines = [
    ...billLine(settlement.bill_id),
    `Still not marked paid: ${provider} ${amount ? `$${amount}` : ''}`.trim(),
    days != null ? `Requested ${days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'} ago`}.` : null,
    // A scheduled charge is asked about on its own date, so an early reminder
    // may well be the first time the payment has actually posted. Repeat where
    // to look rather than assuming they remember from the first notification.
    settlement.source === 'scheduled_check' && route?.verify_at
      ? `CHECK FIRST: ${route.verify_at} — only pay if it shows as received.`
      : null,
    '',
    `Send ${formatBtc(settlement.sats)} BTC (${formatSats(settlement.sats)} sats)`,
    destinationLine(settlement.rail, settlement.address, settlement.address_position),
    settlement.rate_usd
      ? `Quoted at $${Number(settlement.rate_usd).toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}/BTC${days ? ` (${days} day${days === 1 ? '' : 's'} ago — the market has moved since)` : ''}`
      : null,
    settlement.uri,
    // Only `null` is dropped. An empty string is a deliberate blank line, and
    // filtering both ran the request block straight into the text above it.
  ].filter((line) => line !== null);


  return {
    url,
    title: headerSafe([`Reminder ${nth}`, provider, amount ? `$${amount}` : null, 'not paid']
      .filter(Boolean)
      .join(' - ')),
    body: lines.join('\n'),
    tags: null,
    // Lower than the original request: this is a nudge about something already
    // asked, not news.
    priority: 3,
    click: null,
    actions: paymentActions({
      appUri: headerSafeUri(walletUri(settlement.rail, settlement.uri)),
      paid: paidUrl(env, settlement),
    }),
    token: (env.NTFY_TOKEN || '').trim() || null,
  };
}

/** Whole days between an ISO timestamp and a YYYY-MM-DD date. */
function daysBetween(createdAt, today) {
  if (!createdAt || !today) return null;
  const from = Date.parse(String(createdAt).slice(0, 10) + 'T00:00:00Z');
  const to = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.max(0, Math.round((to - from) / 86_400_000));
}

/** Publish a reminder. Same never-throw contract as sendNotification. */
export async function sendReminderNotification(input, deps = {}) {
  const note = buildReminderNotification(input);
  if (!note) return { notified: false, skipped: true };
  return publish(note, deps.fetchImpl);
}

/**
 * Publish a deferred payment request. Same never-throw contract as
 * sendNotification.
 */
export async function sendDueCheckNotification(input, deps = {}) {
  const note = buildDueCheckNotification(input);
  if (!note) return { notified: false, skipped: true };
  return publish(note, deps.fetchImpl);
}

/**
 * @returns {{url: string, title: string, body: string, tags: string, priority: number,
 *            click: string|null, token: string|null}|null} null means "do not notify"
 */
export function buildNotification(result, env = {}, deps = {}) {
  const quote = deps.quote ?? null;
  const settlement = deps.settlement ?? null;
  const url = (env.NTFY_URL || '').trim();
  if (!url) return null;

  const presentation = PRESENTATION[result?.outcome];
  if (!presentation) return null;

  // Mail no template claimed, and mail that broke the Worker. Neither has a
  // biller, an amount or a payment request, so both return before any of the
  // machinery below — which would otherwise render them as "unknown biller".
  if (result.outcome === OUTCOMES.IGNORED || result.outcome === OUTCOMES.ERROR) {
    return {
      url,
      title: headerSafe([presentation.prefix, unmatchedFrom(result)].filter(Boolean).join(' - ')),
      body: unmatchedLines(result).join('\n'),
      tags: presentation.tags,
      priority: presentation.priority,
      click: null,
      actions: null,
      token: (env.NTFY_TOKEN || '').trim() || null,
    };
  }

  const route = result.routeId
    ? routeById(result.routeId, routesFor(env))
    : null;
  const provider = route?.name || result.routeId || 'unknown biller';
  const parser = route?.parser_id || result.routeId || 'unknown';
  const amount = result.facts ? formatCents(result.facts.total_charged_cents) : null;

  const titleParts = [presentation.prefix, provider, amount ? `$${amount}` : null].filter(Boolean);
  // The sats figure belongs in the title: it is the number the btc_payer is
  // being asked to part with, and on a lock screen the title is often all they
  // read before tapping.
  if (quote?.status === QUOTE_STATUS.OK) {
    // No arrow: the parts are already joined with " - ", and an arrow here
    // renders as "$1.00 - -> 1,626 sats".
    titleParts.push(`${quote.satsDisplay} sats`);
    if (quote.isLast) titleParts.push('LAST ADDRESS');
  } else if (quote && quote.status !== QUOTE_STATUS.NOT_A_TRIGGER) {
    // Visible on the lock screen without opening the notification: a trigger
    // that produced no request is a thing to act on, not a thing to ignore.
    titleParts.push('NO REQUEST');
  }

  const lines = [...billLine(quote?.billId ?? result.billId), provider];
  if (amount) {
    const fee = result.facts.fee_cents != null ? formatCents(result.facts.fee_cents) : null;
    lines.push(`Amount charged: $${amount}${fee != null ? ` (fee $${fee})` : ''}`);
  }
  if (result.facts?.payment_date) lines.push(`Paid: ${result.facts.payment_date}`);
  if (result.facts?.scheduled_date) lines.push(`Scheduled: ${result.facts.scheduled_date}`);
  if (result.facts?.confirmation_id) {
    lines.push(`Confirmation: ${headerSafe(result.facts.confirmation_id, 80)}`);
  }
  lines.push(`Parser: ${parser}`);
  // No `Outcome:` line — the title already says what this is, and the word
  // means nothing to whoever is paying. The REASON is kept where there is one:
  // on `held` and `needs_attention` it is the entire content of the message.
  if (result.reason) lines.push(`Reason: ${headerSafe(result.reason, 200)}`);

  // ---------------------------------------------------------------------------
  // The payment request. The Click target below is the `bitcoin:` URI itself,
  // so one tap opens the btc_payer's wallet with the destination and amount
  // prefilled.
  //
  // What constrains that destination: the address comes from the
  // `bill_addresses` list the proxy_payer supplied, the Worker has no way to
  // insert into that list, each address is allocated exactly once per receipt,
  // and its checksum is verified both on insertion and again before a URI is
  // built. What a tap does NOT bypass is approval — the URI only prefills the
  // payer's own wallet, where they read the amount and sign, or don't.
  //
  // Known limit, worth measuring rather than assuming: whether a given ntfy
  // client hands a non-http scheme to the OS is client-specific, and on iOS
  // which wallet claims `bitcoin:` is undefined when several are installed. The
  // full address and the raw URI are therefore also written into the body, so
  // copy-paste and QR scanning always work.
  const check = deps.scheduledCheck;
  if (result.outcome === OUTCOMES.ACTION_REQUIRED) {
    lines.push('', ...verificationLines(result.facts));
  } else if (quote?.status === QUOTE_STATUS.OK) {
    lines.push('', ...paymentRequestLines(quote));
  } else if (quote && quote.status !== QUOTE_STATUS.NOT_A_TRIGGER) {
    lines.push('', ...refusalLines(quote));
  } else if (check?.ok && check.dueOn) {
    // An advance notice deliberately carries NO payment request. Say when one
    // will arrive, or the silence looks like a failure. Last in the body, after
    // the facts, because it is the instruction rather than part of the receipt.
    lines.push('');
    lines.push('No payment request yet - this is only a heads up.');
    lines.push(`You will get one on ${check.dueOn}, to confirm and pay then.`);
  }

  // Click is the wallet URI when there is one. RELEASE_BASE_URL remains
  // supported and takes precedence if it is ever set, so introducing a review
  // screen later is a config change rather than a code change.
  // A verification's Click target is the confirmation link itself. It is safe to
  // use here only because of what happened upstream: the sender is pinned, DKIM
  // passed, and validateVerification() refused any URL that is not https on one
  // of the hosts pinned in the route.
  if (result.outcome === OUTCOMES.ACTION_REQUIRED) {
    return {
      url,
      title: headerSafe(titleParts.join(' - ')),
      body: lines.join('\n'),
      tags: presentation.tags,
      priority: presentation.priority,
      click: headerSafeUri(result.facts?.confirm_url),
      token: (env.NTFY_TOKEN || '').trim() || null,
    };
  }

  const ok = quote?.status === QUOTE_STATUS.OK;
  // A payment request has NO click target: it carries explicit buttons instead,
  // so a stray tap on the body cannot open a wallet with a payment prefilled.
  // RELEASE_BASE_URL still wins if a review screen is ever configured.
  const base = (env.RELEASE_BASE_URL || '').trim();
  const click =
    base && result.outcome === OUTCOMES.TRIGGER && result.dedupeKey
      ? `${base.replace(/\/$/, '')}/release/${encodeURIComponent(result.dedupeKey)}`
      : null;

  return {
    url,
    title: headerSafe(titleParts.join(' - ')),
    body: lines.join('\n'),
    // A payment request carries no tags: ntfy renders emoji short codes in
    // front of the title, and a lock screen is short enough already.
    tags: ok ? null : notificationTags(presentation, quote),
    priority: notificationPriority(presentation, quote),
    click,
    actions: ok
      ? paymentActions({
          appUri: headerSafeUri(walletUri(quote.rail, quote.uri)),

          paid: paidUrl(env, settlement),
        })
      : null,
    token: (env.NTFY_TOKEN || '').trim() || null,
  };
}

/**
 * Publish, never throw. Returns a small record for logging.
 * @param {object} result classify/ingest result
 * @param {object} env
 * @param {{fetchImpl?: Function, quote?: object|null}} [deps]
 */
export async function sendNotification(result, env = {}, deps = {}) {
  const note = buildNotification(result, env, {
    quote: deps.quote ?? null,
    scheduledCheck: deps.scheduledCheck ?? null,
    settlement: deps.settlement ?? null,
  });
  if (!note) return { notified: false, skipped: true };
  return publish(note, deps.fetchImpl);
}

/** The single place an ntfy POST happens. Never throws. */
async function publish(note, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    Title: note.title,
    Priority: String(note.priority),
  };
  // Omitted, not sent empty: `Tags: ""` would still be a header, and ntfy
  // renders emoji-matching tags in front of the title.
  if (note.tags) headers.Tags = note.tags;
  if (note.click) headers.Click = note.click;
  if (note.actions) headers.Actions = note.actions;
  if (note.token) headers.Authorization = `Bearer ${note.token}`;

  try {
    const res = await doFetch(note.url, { method: 'POST', headers, body: note.body });
    if (res.ok) return { notified: true, status: res.status };

    // A rejected publish MUST carry a reason. This previously returned
    // `{notified: false, status}` with no `error`, and only `error` is
    // persisted — so a refusal was recorded as a bland "not sent" and the
    // status, the only thing that explains it, was computed and discarded.
    // Diagnosing a real failure then meant guessing.
    //
    // ntfy answers with a JSON body naming the cause, e.g.
    // {"code":42901,"error":"limit reached: daily message quota reached"},
    // which is exactly what is needed and is kept here.
    let detail = '';
    try {
      detail = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 180);
    } catch {
      /* a body is a bonus, not a requirement */
    }
    return {
      notified: false,
      status: res.status,
      error: `http_${res.status}${detail ? `: ${detail}` : ''}`,
    };
  } catch (err) {
    // A dead notifier must never cost us the decision we just made.
    return { notified: false, error: String((err && err.message) || err) };
  }
}
