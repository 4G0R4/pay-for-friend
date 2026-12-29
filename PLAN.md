# Plan: a non-custodial, open-source way to let a friend pay for you

**Constraints (locked):** open source, no profit, **never touches anyone's money**, US-only,
Lane 1 (online purchases) + Lane 2 (bills/invoices), PWA-first, capture = QR + URL + manual entry.

`RESEARCH.md` covers why the custodial designs (virtual cards, wallets, gift-card resale) are all
dead ends under these constraints. This document is the design.

---

## 1. The one-sentence architecture

> **Person A creates a signed, self-contained "Ask" that fits in a URL. Person B opens the link and
> pays the merchant or biller directly, on their own site, with their own card. No money, no cards,
> and no accounts ever pass through this software.**

You are building a **payment-intent courier**. The output of the app is always the same thing: a link
to somebody else's payment page, plus the exact values to type into it.

What this buys you: no legal entity, no PSP, no bank, no money transmitter licence, no KYC, no PCI
scope, no funds to lose, ~$0 hosting. A volunteer project can actually sustain this. And the worst
possible bug is a broken link rather than a lost paycheck.

---

## 2. Prior art, and the gap

| Exists | Why it isn't this |
|---|---|
| **[YouPay](https://youpay.co/)** — Shopify app, cart sharing, "neither party sees the other's details", launched US 2022 | **The merchant must install it.** Closed, commercial, opt-in per store. |
| ShareCart / CartShare (Shopify apps) | Same merchant-install dependency |
| Amazon Gift Lists | Amazon only; no amounts, no bills |
| doxo | Custodial aggregator, charges fees, frequently unauthorised by the biller — the reputational anti-pattern |
| Deferit, Unbill, Konexfy | Manage/finance **your own** bills; custodial fintechs |
| Venmo/Cash App requests | Money arrives as untraceable cash; the #1 scam channel |
| Patents: TIO Networks *Brokered Bill Payment* (US2012/0066121); *System for Multiple Account Settlement* (US2016/0275462) | The idea was patented in 2012–2016 and never shipped. Claims centre on a **custodial broker** collecting from payors and remitting — a pure link-router plausibly reads outside them, but worth a freedom-to-operate skim. |

**The empty quadrant is "merchant-independent AND non-custodial."** It's empty because there's no
revenue in it. That is the correct reason for an open-source project to occupy it.

---

## 3. The insight that makes the registry tractable

A naive registry needs 10,000 entries. It doesn't — **the US long tail collapses into ~10 platform
templates**, because billers and merchants nearly all white-label the same handful of systems.

### Lane 2 — bills

**Epic MyChart is the single biggest lever.** The guest-pay path is byte-identical across health
systems, and third-party payment is the *advertised purpose*:

> "Guest Pay allows spouses, family members and others to make online payments on behalf of patients
> without having a MyChart account." — [Reliant Medical](https://mychart.reliantmedicalgroup.org/MyChart/billing/guestpay/), identical wording at [CHC](https://www.mychart.chcfhc.org/CHCMyChart/billing/guestpay)
>
> "Patients need to enter their 'guarantor number' and last name in order to use the guest pay feature." — [HonorHealth](https://mychart.honorhealth.com/mychart/billing/guestpay/payasguest)

Same `/{MyChart}/billing/guestpay/payasguest` path confirmed live at HonorHealth, Henry Ford, Reliant,
Texas Health, UnityPoint, UMass Memorial, Novant, OSF, Univ. of Utah, CHC, and Optum. Epic runs the
EHR at 3,600+ US hospitals. **One template ⇒ hundreds of billers.**

| Template | Fields a third party needs | Coverage |
|---|---|---|
| **Epic MyChart Guest Pay** | guarantor/account # + last name | most large US health systems |
| **Paymentus / InvoiceCloud / KUBRA EZ-PAY / ACI Speedpay / Tyler** | account # + ZIP | the white-label EBPP vendors behind a large share of US utilities, municipalities, insurers |
| **Carrier native** | [T-Mobile Guest Pay](https://www.t-mobile.com/guest-pay) (phone or account #); AT&T FastPay | telecom |
| **Big utilities native** | [PG&E](https://www.pge.com/en/account/manage-my-account/guest-bill-pay.html) acct+ZIP; [DTE](https://www.dteenergy.com/us/en/residential/billing-and-payments/billing/ways-to-pay.html) "pay another customer's bill"; [SCE](https://www.sce.com/customer-service-center/help-center/billing-payments/paying-your-bill/who-else-can-make-payment-to-my-service-account) "Any person can make a payment on a customer's behalf"; CPS; JEA | the large IOUs |
| **Invoice links** — Stripe, Square, PayPal, QuickBooks, Bill.com | none, the URL *is* the credential | freelance / small business / small clinics |

### Lane 1 — purchases

| Template | Mechanism | Coverage |
|---|---|---|
| **Shopify cart permalink** | `https://{shop}/cart/{variant_id}:{qty}?payment=shop_pay` — documented native feature: "Cart permalinks take customers directly to a store cart or checkout with a pre-loaded cart" ([Shopify dev docs](https://shopify.dev/docs/apps/build/checkout/create-cart-permalinks)), "share them directly with customers" ([Help Center](https://help.shopify.com/en/manual/checkout-settings/cart-permalink)) | millions of US stores, **zero merchant cooperation** |
| **Brand e-gift card** | B buys direct from the brand. [Amazon](https://www.amazon.com/dp/B01M1NQ1CE): $5–$2,000, instant, delivery by email / text / **shareable link**, never expires | Amazon, Target, Walmart, Best Buy, DoorDash, Steam, Apple… |
| **Gift list / shared cart** | B buys and ships to A. Amazon shows only "the List owner's name and city" — A's street address stays hidden ([Amazon](https://www.amazon.com/gp/help/customer/display.html?nodeId=GQ8WY4ELS2M747WL)); [Share-A-Cart](https://share-a-cart.com/supported/amazon) covers 220+ retailers | Amazon + long tail |
| **Merchant payment link** | Stripe Checkout link / PayPal invoice at small stores | long tail |

**≈10 templates + a thin data file per biller = realistic national coverage.** Getting this schema
right matters more than any app code.

---

## 4. Data model

Two objects. That is the entire system.

### `Ask` — created by A, travels inside the link
```jsonc
{
  "v": 1,
  "kind": "bill" | "cart" | "giftcard",
  "amount": { "value": 8420, "cur": "USD" },        // minor units; nullable for "whatever you can"
  "route": "epic_mychart",
  "host": "mychart.texashealth.org",                 // for templated routes
  "label": "Texas Health — ER visit",
  "fields": { "guarantor_id": "0293841", "last_name": "Novak" },  // literally B's form inputs
  "note": "the bike thing. no rush",
  "from": "Maya",                                    // a display name; nothing more
  "created": 1771027200,
  "expires": 1771113600
}
```

Rules:
- **Self-contained.** No lookup, no server, no account, on either side.
- **A explicitly chooses every disclosed field.** No contact upload, no phone number, no address book.
- `fields` map 1:1 onto the destination form, because most destinations can't be prefilled — so B gets
  one-tap copy chips instead.

### `PayRoute` — the registry entry
```yaml
id: epic_mychart
kind: biller_platform
name: Epic MyChart — Pay as Guest
url_template: "https://{host}/MyChart/billing/guestpay/payasguest"
host_required: true
fields:
  - {key: guarantor_id, label: "Guarantor / account #", hint: "Top-right of the statement"}
  - {key: last_name,    label: "Guarantor last name"}
prefillable: false
third_party_ok: true          # documented by the platform itself
evidence: "https://mychart.reliantmedicalgroup.org/MyChart/billing/guestpay/"
fees: {ach: "usually free", card: "varies by health system"}
verified: 2026-02-14
```

```yaml
id: shopify_cart_permalink
kind: merchant_platform
detect: {dom: "Shopify.shop", header: "x-shopify-stage"}
url_template: "https://{shop}/cart/{items}?payment=shop_pay"
prefillable: true             # the good case: exact cart, one tap, nothing to type
third_party_ok: true
limitations:
  - "Does not work with selling plans (subscriptions)"
  - "Cannot bypass storefront password protection"
  - "B must enter A's shipping address"
verified: 2026-02-14
```

### Resolver
```
QR payload | pasted URL | typed biller name
  → normalise
  → match registry (domain, host regex, EMVCo TLV merchant id, text tokens)
  → ranked candidate routes
  → A confirms/edits
  → Ask
```
Ranking: **exact-amount prefillable link > guest-pay form > gift card > assisted checkout.**

---

## 5. Lane 2 flows (bills)

**2a — invoice with a payable URL.** A pastes or scans it; the Ask carries it; B taps and pays.
*That's the entire flow.* A day of work, and it already covers Stripe/Square/PayPal/QuickBooks
invoices and every EMVCo QR statement. **Build this first.**

**2b — guest-pay form.** A picks the biller and types the account # plus ZIP/last name. B sees the
biller, the amount, the exact fields with copy buttons, and one big "Open PG&E Guest Pay →" button.
Two fields typed, done, ~60 seconds.
*Detail worth the effort:* surface the registry's **ACH vs card fee** note. Many billers charge
$2–3 for card and nothing for bank. Saving B three dollars is how a free tool earns trust.

**2c — unknown biller.** Degrade to a pre-built "«biller» pay bill online" search plus a one-tap
"contribute this route" flow. Never a dead end.

**Explicit non-goal:** aggregating or remitting on the user's behalf (the doxo model). Custodial,
often unauthorised by the biller, and reputationally toxic. You only ever hand B a link.

## 6. Lane 1 flows (purchases), ranked

**1a — Shopify cart permalink. The headline feature.**
A is on an indie store; the app builds `https://shop.com/cart/44911:1,44913:2?payment=shop_pay`.
B opens a *real checkout, exact items, exact price*, pays with Apple Pay, types A's shipping address.
No merchant install (unlike YouPay), no gift card, no rounding, perfect proof of purchase.
*Implementation note:* variant IDs come from Shopify's public `GET /products/{handle}.js` endpoint —
but that's a cross-origin fetch, and CORS will likely force a tiny read-only proxy. This is the main
thing that pushes the project off pure-static. Ship the manual-variant path first, proxy second.

**1b — brand e-gift card.** Default to **shareable-link delivery** (Amazon supports it) so B never
needs A's email, phone or address. Show A the `redeem_hint` ("Checkout → Gift cards & promotional
codes → Apply") and the shortfall if the card doesn't cover the cart. Own the rough edges honestly:
manual typing on the brand's site, balance ≠ cart, some items ineligible.

**1c — gift list / shared cart.** Amazon Gift List (address hidden by Amazon) or Share-A-Cart elsewhere.

**1d — merchant payment link.** Same as 2a when a small store offers one.

## 7. Capture, and what the platforms actually allow

Two hard findings that shape v1:

- **`BarcodeDetector` is unusable on iOS** — unsupported through Safari 16 and *disabled by default*
  in 17 → 27 TP ([caniuse](https://caniuse.com/mdn-api_barcodedetector),
  [WebKit #281848](https://bugs.webkit.org/show_bug.cgi?id=281848)). → ship **jsQR** in a worker
  (zero WASM), with optional **zbar-wasm** for hard codes, and use native `BarcodeDetector` only where present.
- **Web Share Target is not implemented on iOS at all** ([WebKit #194593](https://bugs.webkit.org/show_bug.cgi?id=194593); Chromium-only).
  → The dream "share this checkout page into the app" flow **needs a native shell**. Don't design v1 around it.

So v1 capture is three doors on one screen:
1. **Paste a link** — Safari share sheet → Copy → app. Covers Shopify, invoices, product pages.
2. **Scan a QR** — jsQR in-browser. Parse EMVCo TLV properly (tag 54 amount, tag 59 merchant, tag 62
   bill number); ~80 lines and it makes scanned statements feel instant.
3. **Type it** — biller picker + amount + account #. Always works; the honest default for paper bills.

## 8. Transport: what fits in a link

| Payload | Size | In the URL fragment? |
|---|---|---|
| Ask, text-only, compressed + base64url | 250–700 chars | ✅ easily |
| Ask + tiny thumbnail | ~1.2 KB | ✅ under the safe limit |
| Ask + photo of the bill | 80–400 KB | ❌ |
| "B paid" status callback | — | ❌ needs a server |

Practical ceiling: **~2,000 chars is universally safe, ~8,000 broadly compatible**
([SO summary](https://stackoverflow.com/questions/417142/what-is-the-maximum-length-of-a-url-in-different-browsers),
[simonw/url-limits](https://github.com/simonw/research/tree/main/url-limits-investigation)).
iMessage/WhatsApp/Signal carry long links fine but render them ugly → ship a "copy message" template
that leads with human text and puts the URL last.

**Therefore:**
- **Core is zero-backend**: `https://host/a#<compressed Ask>`. Encrypt anyway (AES-GCM, key in a
  second fragment segment) so that adding an optional relay later can never make old links readable.
- **Optional, self-hostable relay** for exactly three jobs: bill photos, "B paid" status, and short
  links for SMS. Ciphertext-only, TTL-expiring, no accounts. ~200 lines on a worker + KV, so anyone
  can run their own; the public instance is a convenience, never a dependency.
- Say it plainly in the README: **the link is a bearer token.** Same trust level as texting a friend a
  photo of your bill — which is exactly what it replaces.

## 9. Anti-scam — the part that must not be hand-waved

The FTC logged **41,000+ reports and $212M lost to gift-card/prepaid scams in 2024**
([NCSL](https://www.ncsl.org/state-legislatures-news/details/gift-card-fraud-surges-as-scammers-get-more-sophisticated)),
within **$2.95B of imposter-scam losses in 2024**, rising to **$3.5B in 2025**
([FTC](https://www.ftc.gov/news-events/news/press-releases/2026/06/ftc-data-show-people-reported-losing-3-point-5-billion-imposter-scams-2025)).
A frictionless "my friend needs you to buy a gift card" link is structurally a scam-delivery tool.
Baked into the core, not configurable away:

1. **Interstitial for `kind: giftcard`** on B's page: *"Gift cards are the #1 way scammers get paid.
   If someone contacted you urgently about this, hang up and call them back on a number you already have."*
2. **Rank gift cards last.** Prefer routes where money can only land at the named biller/merchant.
3. **No cash route, ever.** No Venmo/Zelle/crypto fallback. This is simultaneously the anti-scam design
   and what keeps the project out of money transmission.
4. **Provenance on every Ask**: created-at, 24h default expiry, and the raw captured source shown
   verbatim so B can read the destination domain before tapping.
5. **Surface route staleness.** If a registry entry hasn't been verified in a year, say so.
6. No feed, no social graph, no requests to strangers. Friends and family only, by design.

## 10. Registry repo and governance

- Separate repo, `payroutes`, **CC0/MIT** (you *want* other wallets, apps and agents to consume it).
  App repo **AGPL-3.0** to keep hosted forks honest.
- `schema/payroute.schema.json` + CI: schema lint, URL liveness check, duplicate-ID check, staleness warnings.
- Seed ≈40 entries covering a plausible majority: 5 platform templates (Epic, Paymentus, InvoiceCloud,
  KUBRA, Speedpay) + 10 large utilities + 3 carriers + Shopify + 10 gift-card brands + 5 invoice platforms.
- A contribution is one YAML file plus a screenshot of the guest-pay page as evidence — deliberately
  low-skill, so non-developers can carry the long tail. That's what makes it a real community project.
- **Never scrape or auto-submit to biller sites.** You only open their public page in the user's own
  browser. Keeps the project clear of CFAA/ToS arguments and easy to defend.

## 11. Risks

| Risk | Mitigation |
|---|---|
| Registry rot as billers redesign | Liveness CI, `verified` dates, graceful search fallback |
| Brands have no prefill → clunky gift-card flow | Own it: copy chips + a 3-step illustrated card. Still beats texting screenshots |
| Shopify variant lookup needs CORS proxy | Manual path first; tiny read-only proxy as an optional add-on |
| iOS can't share-target | Paste-first v1; native shell only if usage justifies it |
| A fork bolts on a cash lane | AGPL + a prominent "what this will never do" section |
| Patents (TIO Networks et al.) | FTO skim; the non-custodial design avoids the brokered-remittance claims |
| Scam misuse | §9 — and a standing willingness to add friction rather than defend growth |

## 12. Milestones

| # | Deliverable | Est. |
|---|---|---|
| M0 | `payroutes` schema + ~40 seed routes + CI | 1 week |
| M1 | Static PWA: paste/type → Ask → `#fragment` link → B page with route button + copy chips. Lanes 2a, 2b, 1b. | 1–2 weeks |
| M2 | Shopify cart permalink builder + store detection (Lane 1a) — the headline feature | 1 week |
| M3 | QR capture (jsQR + EMVCo TLV parser) | 3–4 days |
| M4 | Optional relay: short links, encrypted evidence images, "B paid" ping | 1 week |
| M5 | Native shell for share-sheet capture | later, only if warranted |

**First commit: the schema plus five route files.** If the registry doesn't feel obviously right,
nothing downstream will.
