# AGENTS.md

Instructions for AI agents working in this repository. Humans want
[README.md](README.md).

## Standing rules

- **Never deploy.** Always ask the user to run `npx wrangler deploy` themselves.
  The same goes for any `wrangler` command that writes to remote state
  (`d1 execute --remote`, `secret put`, routing changes).
- **Setup steps belong in a doc, not a chat reply.** Anything a human must do
  to deploy or to set up a new account goes into
  [docs/deployment.md](docs/deployment.md); anything they must do repeatedly goes
  into [docs/operations.md](docs/operations.md). This project has to stay easy to set up.
- **Bitcoin addresses never enter the repo.** They live in D1, loaded by
  `scripts/add-bill.mjs`. `.gitignore` covers `/*.sql` and `*addresses*.txt`;
  do not add an address to a fixture, a test, or a doc.
- **`.dev.vars` is tracked on purpose** and must keep `NTFY_URL = ""`, so local
  development cannot publish to the user's real phone. It holds no secrets.
  `test/invariants.test.js` fails the build if it disappears or gains a value.
- **Rationale lives next to the code it explains.** These docs stay short; the
  "why" goes in a module docstring or a comment. If you remove a non-obvious
  decision's explanation, move it into the code rather than deleting it.

## What this is

A Cloudflare Worker. A **proxy_payer** pays a **btc_payer**'s recurring US
fiat bill; the Worker reads the biller's receipt email and turns it into a
bitcoin payment request pushed to the btc_payer's phone.

It holds no funds, no keys and no spending authority, and it cannot create or
alter a destination address. `test/invariants.test.js` enforces all of that
mechanically — it fails the build on any signing library, private-key
vocabulary, or `INSERT`/`DELETE`/address-rewriting `UPDATE` in `src/`. Treat
those tests as the specification, not as a formality.

## Repo map

| Path | What lives there |
|---|---|
| `src/worker.js` | The three handlers: `email()`, `fetch()`, `scheduled()` |
| `src/ingest/` | I/O edge: authentication, archive forward, `classify.js` decides the outcome |
| `src/parse/` | **Pure.** Bytes in, facts or a refusal out. `index.js` dispatches |
| `src/parse/billers/` | One file per biller template |
| `src/registry/routes.js` | **Data only**, no functions. Pinned sender identity per biller |
| `src/settle/` | Rate, quote, address allocation, BIP-21, Lightning (LNURL + BOLT11) |
| `src/notify/ntfy.js` | Notification construction. All wallet-scheme knowledge |
| `src/store/` | D1 access |
| `src/web/` | Read-only dashboard, `/paid/<token>`, `/cron/run` |
| `migrations/` | Sequential SQL. Never edit an applied one; add a new file |
| `data/emails/` | Sanitized real receipts, used as golden fixtures |
| `scripts/` | `add-bill.mjs` (human-run loader), `replay.mjs` (dry-run pipeline) |

## Design rules that are load-bearing

- **Fail closed.** Every uncertain path refuses rather than guessing. A wrong
  number here becomes a wrong amount of bitcoin.
- **Settle on the *total charged*, not the bill amount.** The total includes the
  processing fee, which is what actually left the proxy's pocket. SCMU exposes
  the fee separately; PG&E embeds it in the amount string. Reading the wrong
  field shorts the proxy by the fee every month.
- **`status` gates settlement.** An advance notice carries no confirmation
  number; settling on it would send bitcoin before the ACH clears, and ACH can
  fail.
- **Only the topmost `Authentication-Results` counts**, and only when its
  authserv-id is in `TRUSTED_AUTHSERV_IDS`. Our receiving MTA stamps it last,
  so anything the sender authored sits below it. `ARC-Authentication-Results`
  is never consulted — a forwarder controls it. No trusted id configured means
  every completed receipt is `held`.
- **The dedupe key is composite**, never the confirmation id alone: PG&E's is
  six digits and would collide across months. It is
  `biller:confirmation:date:cents`.
- **The raw message is never persisted.** Receipts carry full name, phone,
  email and masked bank details. Only extracted facts are stored; the archive
  copy goes to a human inbox. A test scans the INSERT for any column that could
  hold message content.
- **An address is a consumable, so it is spent last.** Bill lookup, rate fetch
  and bounds check all happen before allocation. A rate outage then costs a
  notification, not an address.
- **One receipt, one address, for ever.** Allocation is keyed on the dedupe key
  and enforced by a unique index, so a re-delivered receipt re-presents the
  *same* destination.
- **Every address is checksum-verified twice** — by the loader before it reaches
  D1, and again on the way out before a URI is built.
- **The request is bounded.** `MAX_SETTLEMENT_SATS` caps any single request, so
  a rate wrong by orders of magnitude produces a refusal rather than an absurd
  ask.
- **A payment URI is never sanitized, only validated.** `headerSafe()`
  substitutes and truncates, either of which would silently alter an address.
  URIs go through `headerSafeUri()` and are used verbatim or dropped.

## Outcomes

`classify.js` returns exactly one of these. Only `trigger` may ever lead to a
payment request.

| Outcome | Meaning |
|---|---|
| `ignored` | Not a pinned biller, or known non-receipt mail from one. Notified at priority 1 |
| `needs_attention` | Pinned biller, but the receipt would not parse |
| `expectation` | An advance notice. Records intent and books a scheduled check |
| `action_required` | Not about money — a verification needing a human to click |
| `error` | The Worker itself threw. Recorded and notified at priority 3 |
| `held` | Completed, but not safe unattended: DKIM unverified, or nothing to dedupe on |
| `trigger` | Completed, authenticated, dedupable |

**Every delivered message notifies**, `ignored` and `error` included. The routed
address is public, so the defence against a flood is priority, not silence.

## Adding a biller

A new file plus a route — never a new branch in shared code.

1. Save a real receipt to `data/emails/<biller>.eml`. **Sanitize it**: replace
   the real name, address, account numbers and recipient with the fixture
   persona (`John Smith`, `john.smith@gmail.com`, `123 Main St`).
2. Write `src/parse/billers/<biller>.js` exporting `id` and
   `parse({ lines, text, headers, root, route })`. Return
   `{ ok: true, facts }` or `{ ok: false, reason }`.
3. Register it in `src/parse/billers/index.js`.
4. Add a route to `src/registry/routes.js` with the pinned sender identity,
   `email_kind`, `dkim_domains` and a `verified` date.
5. Add the envelope to `test/helpers.js` and a golden test to
   `test/parse.golden.test.js`.
6. Run `node scripts/replay.mjs data/emails/<biller>.eml --authserv mx.google.com`
   to see the whole pipeline, then `npm test`.

### Two kinds of refusal, and the difference matters

- `{ ok: false, reason, ignore: true }` — "this is not the kind of mail I
  read". Classified `ignored`, reported as a silent priority-1 "Didn't match".
  Use it only for **known** non-receipts.
- `{ ok: false, reason }` — "this should have parsed and did not". Stays
  `needs_attention` at full priority.

Mail from a pinned biller matching neither a receipt nor a *known* non-receipt
must stay loud. That is the only thing that catches a template change before it
silently swallows a real payment.

### `email_kind`

- `confirmation` — money *has* moved and there is a confirmation id. Settles on
  arrival.
- `advance_notice` — money *will* move on a stated date, no confirmation id.
  Books a `scheduled_check`; a daily cron asks on the day, telling the btc_payer
  to confirm in the biller's own portal first.
- `verification` — not a biller. An operational message needing a human to click
  something. Carries no amount and can never settle. Must declare
  `confirm_url_hosts`; an invariant test fails the build otherwise.

## Testing

```sh
npm test        # 23 files, 480 tests
```

- `test/invariants.test.js` is the structural specification. Read it before
  changing anything in `src/settle/` or `src/store/`.
- `test/parse.golden.test.js` asserts exact facts for each real fixture.
- `test/parse.adversarial.test.js` covers spoofing and malformed input.
- Bills tests build an in-memory D1 from the real migration files via
  `node:sqlite`, which needs **Node 22.5+**. Everything else runs on Node 18.
- `scripts/replay.mjs` is dry-run by default — nothing published, no real
  database touched, `ARCHIVE_TO` forced empty.

A fixture saved out of Gmail carries `mx.google.com` as its topmost
`Authentication-Results`, so it will come out `held` against a production
`TRUSTED_AUTHSERV_IDS`. Pass `--authserv mx.google.com`; replay prints the exact
flag.

## Things that look like bugs and are not

- A payment request sets **no `Click` header**, so the notification body is not
  tappable. With one, brushing the body on a phone opens a wallet with a payment
  prefilled.
- There is **no copy button**. ntfy's iOS client filters out every action type
  but `view` and `http`. The reasoning, and the two rejected alternatives, are
  in `src/notify/ntfy.js`.
- **Pay invoice names a specific app** (`bluewallet:` on-chain, `strike:` on
  Lightning). On iOS a plain `bitcoin:` link opens an arbitrary installed
  wallet — Apple leaves a contested scheme undefined. Measured, not reasoned
  about; see `WALLET_SCHEME` in `src/notify/ntfy.js`.
- **The cron is UTC and ignores daylight saving.** `0 17 * * *` is 09:00 PST /
  10:00 PDT. It must stay after local midnight in UTC terms. See the comment
  above `[triggers]` in `wrangler.toml`.
- **`/paid/<token>` mutates on GET**, which is normally wrong. The trade and its
  mitigations are in `src/web/paid.js`.
- **`SPREAD_FAVOURS` names a party rather than signing a number.** Nobody can
  tell from `-200` who gains.
