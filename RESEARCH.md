# "Pay for a friend" — options research & implementation plan (US only)

Constraints taken from you:
- Purchases: any online checkout, bills/invoices with a pay link, in-person QR
- Users: real-life friends & family
- Compliance appetite: minimal — glue existing rails
- Fund control: undecided → **recommendation: lock funds to the purchase** (reasoning below)

---

## 1. The one thing that decides the whole architecture

The dream UX is "A scans → A instantly gets a card number → A pastes it at checkout → B's card was charged."
That is a **consumer prepaid card program**. It is not a minimal lift:

- Stripe Issuing's standard product **explicitly prohibits consumer use** — "an Issuing card created to fully or partially enable payments for personal, family, or household use… providing a payment method loaded with or that accesses consumer funds" is on the prohibited list. ([Stripe restricted businesses](https://stripe.com/legal/restricted-businesses))
- Stripe's consumer products (Consumer Prepaid Debit Cards, Consumer Credit Issuing) exist but are **private preview / sales-gated**, and require KYC, BSA/AML, Reg E, disclosures. ([docs](https://docs.stripe.com/issuing/consumer-prepaid-debit-cards))
- Lithic / Highnote / Marqeta "program managed" tracks need KYB, a risk assessment, a sponsor bank, and months. ([Lithic onboarding](https://docs.lithic.com/docs/client-onboarding-guide))
- Holding B's money and letting A spend it freely = **money transmission**, licensed in 49 states + DC. 12+ months, capital, bonds. ([CRS](https://www.congress.gov/crs_external_products/R/HTML/R46486.html))

**So: don't build a wallet. Build a router.** Your app never holds money. B's card is charged by a
counterparty who is already licensed, and value lands with A already locked to the purchase.

### Why "locked to the purchase" is the right answer
1. **Regulatory**: closed-loop stored value (merchant gift cards) is explicitly excluded from money transmission in most states (e.g. [SD 43-41B-43](https://sdlegislature.gov/Statutes/43-41B-43), [PA Dept. of Banking letter](https://www.pa.gov/content/dam/copapwp-pagov/en/dobs/documents/interpretive-letters/banking-code-of-1965/050513-gift%20cards%20issued%20by%20retail%20stores.pdf), MI, WV). Paying a biller directly is a payment for goods/services, not a transfer.
2. **Product**: "I know exactly what my $180 went to" is the *only* real differentiator vs. Venmo, which already solves cash-to-a-friend perfectly. Your moat is **proof and intent**, not money movement.
3. **Fraud**: friends-and-family framing + locked funds kills the gift-card-scam and cash-out-fraud vectors that would otherwise sink you.

---

## 2. Recommended architecture: one object, three fulfilment lanes

```
A scans/pastes  →  ASK {amount, merchant, evidence, expiry}  →  link to B
                                                                   │
                    B opens web page (no app install) → pays with card/Apple Pay
                                                                   │
                          ┌────────────────────────────────────────┼───────────────────────────┐
                    Lane 1: online store              Lane 2: bill/invoice          Lane 3: in-person / cash
                    merchant gift card code           direct pay to biller          P2P deep link fallback
                    (Runa / Tango / Amazon)           (Papaya embedded / pay link)  (Venmo/Cash App/PayPal.me)
                                                                   │
                                     A completes purchase → receipt captured → B notified "used"
```

### Lane 1 — Any online store → **instant merchant gift card**
A is at Amazon/Target/Walmart/Nike checkout. B pays; A receives a brand gift-card code in seconds and
pastes it into the merchant's "gift card / promo code" field. Funds are locked to that brand.

- APIs: [Runa](https://runa.io/gift-card-api) (2,000+ brands, no setup fee, integrate in ~a day),
  [Tango RaaS](https://www.tangocard.com/gift-card-api), [Amazon Incentives API](https://developer.amazon.com/incentives-api)
  (no program fees, codes never expire — get this one directly, Amazon is 40%+ of your volume).
- Covers maybe 60–75% of real "help me buy this" cases (big-box, apparel, food delivery, gaming, travel via brand cards).
- **Revenue**: brand discounts/rebates on the wholesale rate are real margin. This is the only lane that pays for itself.
- Gap: long-tail merchants (Shein, a random Shopify store, an airline). Handle those with Lane 1b.

### Lane 1b — Long-tail merchant → **"B buys it, ships to A"** (assisted checkout)
A shares a cart link + shipping address; B opens it and checks out on the merchant site with their own
card. Zero money touches you, works on literally any store. Precedent: Amazon Gift Lists ("only the
list owner's name and city appear on the address"), and [Share-A-Cart](https://share-a-cart.com/supported/amazon)
which already does cross-retailer cart links for 220+ retailers.
Your value-add: capture the cart, mask A's address, confirm the order, log it. Manual-ish but ships in days.

### Lane 2 — Bills / invoices → **B pays the biller directly**
- If the invoice has a pay link or QR: you just parse it, present a clean summary to B, and send B to the
  biller's own hosted payment page. You're a courier of a URL. Zero regulation, zero integration.
- If it's a paper bill / account number: embed [Papaya](https://papayapay.com/embedded) ("Embedded Bill
  Pay", snap-a-photo → pays any biller, integration in weeks) or Method Financial for loans/liabilities.
  Papaya is the licensed party; you're a UI.

### Lane 3 — In-person QR / true cash → **deep-link to existing P2P**
Don't fight Venmo. If the need can't be locked (a taxi, a farmers market), generate a prefilled
Venmo/Cash App/PayPal.me/Zelle deep link with amount + note + the scanned evidence attached in your app.
You keep the *record and context*; the licensed rails move the money.
(If the merchant is a chain — Starbucks, CVS, Chipotle — route it to Lane 1 as a brand card instead.)

---

## 3. The UX that makes it feel magic

1. **Capture**: one camera button. A VLM (Gemini Flash / GPT-4.1-mini) reads a checkout screenshot,
   a paper bill, or a QR (EMVCo QR, GS1 biller barcode parsed deterministically) and produces
   `{merchant, amount, currency, url, account_no, due_date, confidence}`. Screenshot-of-checkout is the
   killer input — no merchant integration needed, ever.
2. **Ask**: A confirms, adds one line of context, picks a friend. Creates a signed, single-use,
   time-boxed Ask.
3. **Handoff**: universal link over iMessage/SMS/WhatsApp. **B must NOT need to install the app** in v1 —
   B lands on a web page with Apple Pay / Google Pay / card, one tap, done. This single decision is worth
   more than any other feature.
4. **Close the loop**: when A redeems the code / order confirms, B gets a "your $84 became: Target order
   #123" push with the receipt. This is your retention and your trust story.
5. **Ledger**: an informal "you owe / gifted" tab between the two friends. No settlement, just memory.

---

## 4. Money flow & who is the merchant of record

For Lane 1 you are reselling gift cards, so **you are the MoR**: B pays *you* via Stripe/Adyen for a
digital gift card, you buy it from Runa/Tango. That is a sale of goods, not money transmission — but:

- **Prepaid/stored-value resale is a restricted category for Stripe.** Disclose your model to Stripe
  underwriting *before* you build, or plan for Adyen/Checkout.com. Getting silently shut off at
  10k users is the single biggest operational risk in this plan.
- Chargeback exposure is real (B disputes, A already spent the code). Mitigate: friends-only graph,
  limits, delay on first transaction, 3DS on B's payment, no reload of unknown recipients.
- CARD Act / state gift-card rules (no expiry, fee limits) — your supplier handles issuance, but read
  your reseller agreement.

For Lanes 1b, 2, 3 you touch nothing. Ideal.

---

## 5. Abuse controls (non-negotiable, gift codes are scam currency)

- Both sides verified phone; A and B must have a prior relationship signal (contact match, or B initiated).
- Per-user and per-pair velocity limits; low ceiling ($150?) on the first N transactions.
- Interstitial for B: "Did someone contact you urgently asking for this? Call them first." Real friends
  will shrug it off; it stops the classic romance/impersonation scam.
- No cash-out lane inside your product. Ever. (Another reason to lock funds.)
- Log the evidence image with every Ask — it's both UX and your fraud audit trail.

---

## 6. Suggested build order

| Phase | Scope | Effort |
|---|---|---|
| 0 | Concierge MVP: no payments code at all. Ask → link → B pays via Stripe Payment Link → you buy the gift card by hand. Validate demand with 50 pairs. | days |
| 1 | Lane 1 automated (Runa or Amazon Incentives) + Lane 3 deep links + web-based B payment page | 3–5 weeks |
| 2 | Lane 2 pay-link parsing, then Papaya embedded bill pay | +3 weeks |
| 3 | Lane 1b assisted checkout / cart sharing for long-tail merchants | +3 weeks |
| 4 | *Only if traction*: real one-time virtual card via Lithic/Highnote/Stripe consumer prepaid program | 6–12 months, lawyer + capital |

**Stack**: Expo (RN) app + Next.js pay page; Postgres/Supabase; Stripe Checkout for B; Runa API; VLM for
capture; universal links + APNs/FCM.

**Before phase 1**: buy 4–6 hours of a fintech regulatory lawyer (~$3–8k) for a memo on (a) closed-loop
gift card resale in your top 10 states, (b) whether your Lane 2 pass-through is agent-of-payee or nothing
at all. Cheap insurance, and PSPs will ask for it.

---

## 7. What I'd explicitly not do

- ❌ Store B's card and charge it "on behalf of A" at arbitrary merchants — network rules and MoR rules break, and it looks like money transmission.
- ❌ A wallet balance A can spend anywhere — MTL, 12+ months.
- ❌ Require B to download an app to help a friend once — you'll lose 70% of B's.
- ❌ Build for strangers/creators in v1 — the fraud economics are completely different.
