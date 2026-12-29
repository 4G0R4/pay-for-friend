/**
 * Biller routes. DATA ONLY — no functions, so this file stays lintable by CI and
 * trivially reviewable. `parser_id` points into src/parse/billers.
 *
 * `verified` is surfaced in the UI and warned on by CI once stale: these
 * templates rot whenever a biller redesigns.
 *
 * ## email_kind — the two shapes of biller mail
 *
 * `'confirmation'` — the mail says money HAS moved, and carries a confirmation
 *   id. Settles on arrival: the notification carries the payment request.
 *
 * `'verification'` — not a biller at all. An operational message that needs a
 *   human to click something, such as Gmail's forwarding confirmation. It can
 *   never settle and never carries an amount; it produces an `action_required`
 *   outcome and a notification whose Click target is the confirmation link.
 *
 * `'advance_notice'` — the mail says money WILL move on a stated date, with no
 *   confirmation id. It cannot settle on arrival; paying then would send bitcoin
 *   before the ACH clears, and ACH can still fail. Instead the notice records an
 *   expectation plus a scheduled check, and a daily cron presents the payment
 *   request on the day AFTER the stated date, telling the btc_payer to confirm
 *   in the biller's own portal before paying.
 *
 * Every route must declare one; test/invariants.test.js enforces it.
 */
export const ROUTES = [
  {
    id: 'scmu',
    name: 'City of Santa Cruz Municipal Utilities',
    parser_id: 'scmu',
    email_kind: 'confirmation',
    platform: 'SpryPoint SpryEngage',
    // Pinned sender identity. The header From is the primary signal; the
    // envelope domain is corroborating only, since it is spoofable without DKIM.
    from_addresses: ['scmu@utilities.santacruzca.gov'],
    from_domains: ['utilities.santacruzca.gov'],
    envelope_domains: ['mgi4.utilities.santacruzca.gov'],
    dkim_domains: ['mgi4.utilities.santacruzca.gov', 'mailgun.org'],
    amount_source: 'receipt_email',
    settlement: 'biller_autopay',
    // Autopay is full-balance-on-due-date with no cap field (verified in the
    // portal's preauthorized-payments wizards).
    autopay_cap_supported: false,
    fees: {
      ach: { cents: 0, note: 'Processing fee 0.00 on a real E-Check receipt' },
      card: { percent: 3, note: 'City policy, resolution NS-30,473, 1 Jul 2025' },
    },
    reversal_exposure_days: 120,
    verified: '2026-11-26',
    evidence: [
      'https://utilities.santacruzca.gov/customer/finance/one-time-pay',
      'https://www.santacruzca.gov/Services/Pay-Online',
    ],
  },
  {
    id: 'pge',
    name: 'Pacific Gas and Electric',
    parser_id: 'pge',
    email_kind: 'confirmation',
    platform: 'KUBRA',
    from_addresses: ['donotreply@billpay.pge.com'],
    from_domains: ['billpay.pge.com'],
    envelope_domains: ['kubra.billpay.pge.com'],
    dkim_domains: ['billpay.pge.com', 'sendgrid.info'],
    amount_source: 'receipt_email',
    settlement: 'biller_autopay',
    autopay_cap_supported: true, // "Set a maximum payment amount"
    fees: {
      ach: { cents: 0, note: 'Free only when signed in; guest payments are charged' },
      card: { cents: 150, note: '$1.50 residential; appears inside the amount string' },
    },
    reversal_exposure_days: 120,
    verified: '2026-11-26',
    evidence: [
      'https://www.pge.com/en/account/manage-my-account/guest-bill-pay.html',
      'https://www.pge.com/en/account/billing-and-assistance/pay-my-bill/auto-pay.html',
    ],
  },
  {
    id: 'sunrun',
    name: 'Sunrun',
    parser_id: 'sunrun',
    // Sunrun mails ONLY an advance notice, and sends nothing when the ACH
    // actually lands — confirmed by inbox search, and there is no API to ask:
    // Sunrun's only documented API is telemetry, and its ToS section 8 forbids
    // scraping the portal. So settlement is deferred to a cron, and the human
    // confirms in mySunrun before paying.
    email_kind: 'advance_notice',
    // Where the btc_payer has to look to confirm the charge landed. Quoted
    // verbatim in the notification, so it must stay accurate.
    verify_at: 'mySunrun -> Billing -> payment history',
    platform: 'Salesforce Marketing Cloud',
    from_addresses: ['no-reply@email.sunrun.com'],
    from_domains: ['email.sunrun.com'],
    envelope_domains: ['bounce.email.sunrun.com'],
    dkim_domains: ['email.sunrun.com', 's11.y.mc.salesforce.com'],
    amount_source: 'receipt_email',
    settlement: 'biller_autopay',
    autopay_cap_supported: false,
    fees: { ach: { cents: 0, note: 'None stated' }, card: null },
    reversal_exposure_days: 60,
    // Sunrun mails an ADVANCE notice only, with no confirmation number, so it
    // can never trigger a settlement on its own.
    notice_only: true,
    verified: '2026-11-26',
    evidence: [],
  },
  {
    id: 'wodify',
    name: 'CrossFit Seabright (Wodify)',
    parser_id: 'wodify',
    email_kind: 'confirmation',
    platform: 'Wodify (Amazon SES)',
    // SHARED SENDER. Unlike the utilities, this address is Wodify's generic
    // outbound identity for every gym on the platform, not a billing-only
    // address. The gym appears only in Reply-To (Info@crossfitseabright.com)
    // and in the body prose. Pinning Reply-To was considered and rejected: it
    // is trivially spoofable and unsigned, so it would add the appearance of
    // specificity without the substance. The parser instead stays silent on
    // any Wodify mail that is not an invoice.
    from_addresses: ['info@wodifymail.com'],
    from_domains: ['wodifymail.com'],
    envelope_domains: ['emails.wodifymail.com'],
    // Wodify signs with its own domain; SES adds a second signature.
    dkim_domains: ['wodifymail.com', 'amazonses.com'],
    amount_source: 'receipt_email',
    settlement: 'biller_autopay',
    // Membership renews at a fixed price on a fixed cycle; there is no
    // member-settable cap in Wodify's payment settings.
    autopay_cap_supported: false,
    // The invoice reports Subtotal / Tax / Final Charge and no processing-fee
    // line. The observed receipt was paid from a checking account with Final
    // Charge equal to Subtotal, i.e. nothing added. Card surcharges in Wodify
    // are a per-gym setting and have not been observed on this account.
    fees: {
      ach: { cents: 0, note: 'Final Charge equals Subtotal on an observed ACH receipt' },
      card: null,
    },
    // NACHA consumer window for an unauthorized debit, as for Sunrun.
    reversal_exposure_days: 60,
    verified: '2026-12-23',
    evidence: ['https://www.wodify.com/'],
  },
  {
    // NOT a biller. Gmail's "please confirm forwarding to this address"
    // message, which has to be clicked before Gmail will forward anything.
    //
    // Without this route, pointing the routing rule at the Worker makes
    // forwarding impossible to enable: the Worker swallows the confirmation.
    id: 'gmail-forwarding',
    name: 'Gmail forwarding confirmation',
    parser_id: 'gmail-forwarding',
    email_kind: 'verification',
    platform: 'Google',
    from_addresses: ['forwarding-noreply@google.com'],
    from_domains: ['google.com'],
    // Cloudflare's forwarder SRS-rewrites the return path to the receiving
    // domain, so the envelope domain is deployment-specific and pinning it
    // would break on someone else's zone. It is corroborating only.
    dkim_domains: ['google.com'],
    // The URL comes out of an email body and becomes a tappable link in a
    // notification, which is exactly the shape of a phishing payload. Only
    // these hosts may ever appear as a Click target; see validateVerification
    // in src/parse/index.js.
    confirm_url_hosts: ['mail-settings.google.com', 'mail.google.com'],
    // The confirmation URL IS the payload here, so URL-only lines must survive
    // normalisation. Off everywhere else, where they are tracking noise.
    keep_urls: true,
    // Nothing about money. Present so a reader of this file is not left
    // wondering whether settlement could somehow apply.
    amount_source: null,
    settlement: null,
    autopay_cap_supported: false,
    fees: { ach: null, card: null },
    reversal_exposure_days: 0,
    verified: '2026-11-30',
    evidence: ['https://support.google.com/mail/answer/10957'],
  },
];

/**
 * Diagnostic route that matches ANY sender. Deliberately NOT part of ROUTES:
 * it is appended only when ENABLE_TEST_ROUTE is set, so a wildcard sender can
 * never be left switched on by accident.
 *
 * `from_any` routes are matched LAST (see matchRoute), so this can never shadow
 * a real biller even while enabled.
 */
export const TEST_ROUTE = {
  id: 'test',
  name: 'Diagnostic test route (any sender)',
  parser_id: 'test',
  email_kind: 'confirmation',
  platform: 'n/a',
  test_only: true,
  from_any: true,
  // A wildcard sender cannot pin a signing domain, so accept any dkim=pass.
  // The trusted-authserv check still applies, so TRUSTED_AUTHSERV_IDS must be
  // configured before this route can reach `trigger`.
  dkim_any: true,
  dkim_domains: [],
  amount_source: 'receipt_email',
  settlement: 'biller_autopay',
  autopay_cap_supported: false,
  fees: { ach: null, card: null },
  reversal_exposure_days: 0,
  verified: '2026-11-26',
  evidence: [],
};

/**
 * Routes active for a given environment. Set ENABLE_TEST_ROUTE to any truthy
 * value to append the wildcard diagnostic route.
 */
export function routesFor(env = {}) {
  const on = env.ENABLE_TEST_ROUTE;
  const enabled = on === true || (typeof on === 'string' && on !== '' && on !== '0' && on.toLowerCase() !== 'false');
  return enabled ? [...ROUTES, TEST_ROUTE] : ROUTES;
}

export function routeById(id, routes = ROUTES) {
  return routes.find((r) => r.id === id) || null;
}
