# Vercel deployment option

A second way to run this tool on Vercel, next to the Cloudflare deployment in
[deployment.md](deployment.md). The Cloudflare Worker stays untouched.

Both deployments run the same `src/` code. Vercel supplies the HTTP entry point,
the cron trigger, a database and an inbound-mail webhook — the four things
Cloudflare currently provides natively.

## What is built now

- `api/index.js` — HTTP entry point for `/`, `/paid/<token>`, `/cron/run`,
  `/healthz` (via rewrites in `vercel.json`).
- `api/cron.js` — daily cron, protected by `CRON_SECRET`; runs the same due
  checks and reminders as the Worker's `scheduled()`.
- `api/email.js` — inbound-mail webhook, protected by `EMAIL_WEBHOOK_SECRET`;
  accepts JSON `{ from, to, rawBase64 }` and calls `handleIncomingEmail`.
- `src/vercel/db.js` — D1-shaped adapter over the Turso HTTP pipeline API.
- `src/vercel/env.js`, `src/vercel/http.js`, `src/vercel/cron.js`,
  `src/vercel/email.js`, `src/vercel/secret.js` — the logic those functions use.
- `vercel.json` — rewrites and the `0 17 * * *` cron.
- `test/vercel.test.js` — adapter, env, HTTP, cron and webhook tests.

Bills are loaded with `scripts/add-bill.mjs --turso` (see
[operations.md](operations.md#load-into-the-vercelturso-database)); it reads
`TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` from the environment and keeps the
checksum gate and confirmation prompt. The inbound mail relay (Option A) is not
in this repo yet.

Vercel-only environment variables: `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`,
`CRON_SECRET`, `EMAIL_WEBHOOK_SECRET`, `ARCHIVE_FORWARD_URL`. Leave
`REQUIRE_ACCESS` empty on Vercel; the Worker's `Cf-Access-Jwt-Assertion` check
cannot pass there.

## Live deployment (2026-12-29)

- Vercel project `pay-for-friend` (team `4g0r4s-projects`), production URL
  `https://pay-for-friend.vercel.app`, `PUBLIC_BASE_URL` set to that URL.
- Turso database `pay-for-friend` (group `default`, `aws-us-east-1`), all eight
  migrations applied.
- Production variables set: `TRUSTED_AUTHSERV_IDS=mx.cloudflare.net`,
  `NTFY_URL=https://ntfy.sh/payforfriend-test`, `RATE_SOURCE=kraken`,
  `SPREAD_BPS=200`, `SPREAD_FAVOURS=btc_payer`,
  `MAX_SETTLEMENT_SATS=5000000`, `MIN_SETTLEMENT_SATS=1000`,
  `MAX_PAYMENT_REMINDERS=14`, `PUBLIC_BASE_URL`, `TURSO_DATABASE_URL`,
  `TURSO_AUTH_TOKEN`, `CRON_SECRET`, `EMAIL_WEBHOOK_SECRET`.
- `RATE_SOURCE=kraken` because Coinbase returned no usable rate from the Vercel
  function (`quoteStatus: no_rate`); Kraken returned a quote on the same
  receipt. `wrangler.toml` still uses the default Coinbase source.
- Empty variables (`ARCHIVE_TO`, `NTFY_TOKEN`, `RELEASE_BASE_URL`,
  `REQUIRE_ACCESS`, `ENABLE_TEST_ROUTE`) are unset; code treats unset as empty.
- Deployment Protection is at Vercel's default
  (`all_except_custom_domains`): preview and generated deployment URLs need a
  Vercel login, production alias stays public. `all` was tried and reverted —
  it also blocks Vercel Cron and the email webhook (neither sends the bypass
  header), and blocks `/paid/<token>` for the payer.
- Inbound mail still needs the Option A relay; no archive inbox is set, so
  `ARCHIVE_TO` is empty and nothing is forwarded.

## What carries over and what must change

| Part today | On Vercel | Note |
|---|---|---|
| `src/parse/`, `src/ingest/classify.js`, `src/settle/`, `src/notify/`, `src/web/` | **Unchanged** | Pure code, Web APIs only, no `node:` imports |
| `src/store/*` | **Unchanged** | Talks to a D1-shaped `db.prepare().bind().first()/all()/run()`; needs a shim with that shape |
| `fetch()` in `src/worker.js` | Wrapped by a Vercel Function | Same routes: `/`, `/paid/<token>`, `/cron/run`, `/healthz` |
| `email()` in `src/worker.js` | Replaced by an inbound-mail webhook | Vercel has no inbound email handler |
| `scheduled()` in `src/worker.js` | Replaced by a Vercel Cron calling an HTTP route | Daily cron only on the Hobby plan |
| D1 binding `DB` | SQLite over HTTP (for example Turso) + a D1-compatible shim | Keeps the eight migrations and all store code as they are |
| `wrangler.toml` `[vars]` | Vercel project environment variables | Same names, same fail-closed defaults |
| Cloudflare Access | Vercel Deployment Protection | `/paid/<token>` must stay reachable without a login |
| `message.forward(ARCHIVE_TO)` | Provider or relay does the archive forward | The function receives the raw bytes, it cannot SMTP them |
| `scripts/add-bill.mjs` (`wrangler d1 execute`) | `--turso` target using `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` | Same checksum checks and confirmation prompt |
| `wrangler tail` | Vercel function logs | Same JSON `log(...)` lines |

## Step 1 — Database

D1 is Cloudflare-only. The store code already uses only a small SQLite-shaped
surface (`db.prepare(sql).bind(...).first()` / `.all()` / `.run()`, `?1`
placeholders, `RETURNING`, partial unique indexes). `diagnoseBinding` in
`src/store/events.js` even checks `typeof env.DB.prepare === 'function'`, so a
shim implementing that shape needs no change to `src/store/`.

Plan:

1. Choose a SQLite-compatible database with an HTTP API (Turso is the obvious
   fit; Neon is Postgres and would need the numbered placeholders and some DDL
   rewritten — avoid unless there is a reason).
2. Add `src/vercel/db.js`: builds `DB` from env vars and implements
   `prepare().bind().first()/all()/run()` over `fetch`. **Use `fetch`, not an
   npm client**: `test/invariants.test.js` requires zero runtime dependencies in
   `src/`. If a client library is ever added, that invariant must be changed on
   purpose, not by accident.
3. Apply `migrations/0001` … `0008` once with the database's own CLI or SQL
   endpoint. Do not edit applied migrations.
4. `scripts/add-bill.mjs --turso` loads bills and addresses into Turso the same
   way, with the same checksum gate and confirmation prompt. It reads
   `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` from the environment.

Keep the fail-closed behaviour: no `DB` means no payment request, and the
dashboard says why.

## Step 2 — Inbound email

This is the one part Vercel does not provide. Two ways to get raw mail to
`handleIncomingEmail`:

**Option A — Cloudflare Email Routing relays to Vercel (recommended first).**

Keep the domain's MX on Cloudflare. The routing rule points at a very small
relay Worker that POSTs `{ from, to, rawSize, rawBase64 }` to the Vercel
webhook with a shared secret, and does the `ARCHIVE_TO` forward itself. Why
this is the safe default:

- `Authentication-Results` is still stamped by `mx.cloudflare.net`, so
  `TRUSTED_AUTHSERV_IDS` stays the same value.
- The receiving MTA is still the one trusted hop. No new trust decision.
- Cloudflare Email Routing still carries the destination-verification mail.

The relay is a separate, tiny Worker file; it does not replace `src/worker.js`.
The Vercel side treats the POST as untrusted unless the shared secret matches,
and still runs the same fail-closed DKIM verdict.

**Option B — pure Vercel, MX at an inbound-mail provider.**

Move MX to a provider that posts the raw MIME to a webhook (inbound parse
products in this space change; pick one and verify its current docs before
committing). This needs:

- The provider's topmost `Authentication-Results` authserv-id, observed from a
  real log line, then set in `TRUSTED_AUTHSERV_IDS`. Do not guess it.
- Proof that the provider preserves the original `From` header and the biller's
  DKIM signature. If it rewrites either, receipts stay `held` — correct, but
  useless.
- A way to send the archive copy to `ARCHIVE_TO`, and a way to receive the
  Gmail forwarding confirmation mail.

The webhook function (`api/email.js`) builds the same message object the
current `email()` handler expects:

```js
{ from, to, rawSize, raw: Uint8Array, forward: async (addr) => { ... } }
```

Body size matters: Vercel Functions cap request bodies (about 4.5 MB), below
`MAX_RAW_BYTES` (25 MB). The webhook must check the real size and return
`ignored / raw_too_large` rather than truncating a message. A truncated message
is worse than a refused one.

## Step 3 — HTTP surface

Add `api/index.js` (or a catch-all function) that:

1. Builds `env` from Vercel environment variables and the database shim.
2. Calls the existing `fetch` logic from `src/worker.js`.

Routes stay the same: `/`, `/paid/<token>`, `/cron/run`, `/healthz`. A
`vercel.json` rewrite sends those paths to the one function so the dashboard
and paid links keep their URLs. Do not duplicate handler logic in the function.

## Step 4 — Scheduled job

Add `api/cron.js` that runs the same two steps as `scheduled()`:
`runDueChecks` then `runReminders`, in that order. Add a daily entry to
`vercel.json`:

```json
{ "crons": [{ "path": "/api/cron", "schedule": "0 17 * * *" }] }
```

Protect it with a `CRON_SECRET` (Vercel sends `Authorization: Bearer
<CRON_SECRET>`) and reject anything else. Keep the UTC reasoning from the
comment above `[triggers]` in `wrangler.toml`: 17:00 UTC is morning in
California and after local midnight. Note that Vercel may run a cron inside a
window around the scheduled minute; the code already uses `due_on <= today`, so
a late run still fires the right day.

`/cron/run` (manual button) stays as it is.

## Step 5 — Dashboard access

Cloudflare Access does not exist here. `REQUIRE_ACCESS` checks for
`Cf-Access-Jwt-Assertion`, which Vercel never sends, so leaving it on would make
every dashboard request 403.

Status: not solved by Vercel Deployment Protection alone. Vercel Authentication
set to `all` protects every path at the edge, including `/api/cron`,
`/api/email` and `/paid/<token>`. Vercel Cron cannot send a Protection Bypass
header, and the payer's phone would need a Vercel login for the mark-paid link.
`all_except_custom_domains` (Standard Protection) leaves the production alias
public. Options: app-level auth for `/` only, or a custom domain with a
host-level gate while keeping the `vercel.app` host for webhook, cron and paid
links.

Requirements for whichever option is chosen:

- Dashboard needs a login.
- Keep `/paid/<token>` reachable from a phone notification without a login,
  exactly as the Cloudflare doc discusses: the token is the capability.
- `/api/cron` and `/api/email` must stay reachable (they do their own
  `CRON_SECRET` / `EMAIL_WEBHOOK_SECRET` checks).
- Do not disable protection on the whole production deployment to get `/paid/`
  working.

## Step 6 — Environment variables

Set every `[vars]` from `wrangler.toml` in the Vercel project. Same names, same
values, same fail-closed defaults:

`TRUSTED_AUTHSERV_IDS`, `ARCHIVE_TO`, `NTFY_URL`, `NTFY_TOKEN`,
`RELEASE_BASE_URL`, `RATE_SOURCE`, `SPREAD_BPS`, `SPREAD_FAVOURS`,
`MAX_SETTLEMENT_SATS`, `MIN_SETTLEMENT_SATS`, `PUBLIC_BASE_URL`,
`MAX_PAYMENT_REMINDERS`, `REQUIRE_ACCESS`, `ENABLE_TEST_ROUTE`.

Plus the new Vercel-only ones: database URL and token, webhook shared secret,
`CRON_SECRET`. Secrets go in Vercel environment variables, never in the repo
and never in `.dev.vars`.

## Step 7 — Domain

`PUBLIC_BASE_URL` must be the https hostname the phone can open. With Option A,
Cloudflare keeps the domain's MX for email; the web hostname can point at Vercel
via DNS. Keep the Cloudflare DNS record for mail intact. Change one record at a
time and test `/healthz` before sending real mail.

## Verification checklist

- [x] Database created; all eight migrations applied; dashboard lists rows
- [x] `GET /healthz` returns `ok`
- [ ] Dashboard is protected; unknown `/paid/<token>` returns 404 — unknown
      `/paid/` returns 404, but the production dashboard is public under
      Standard Protection (see Step 5)
- [x] One receipt replayed through the deployed webhook shows the right
      `observedAuthservId` in the logs (`mx.google.com` on the SCMU fixture,
      held as `untrusted_authserv_id` because `TRUSTED_AUTHSERV_IDS` is
      `mx.cloudflare.net`)
- [ ] `TRUSTED_AUTHSERV_IDS` set from that observation; a real receipt reaches
      `trigger` — needs the inbound relay and live biller mail
- [ ] `ARCHIVE_TO` copy arrives — needs the inbound relay and archive inbox
- [x] `/api/cron` rejects a request without `CRON_SECRET` (401) and accepts it
      with the secret (200)
- [x] A test bill on the `test` route produces a notification, then is
      deactivated (`test-me` bill set `active=0`, `ENABLE_TEST_ROUTE` removed
      and redeployed)
- [x] `PUBLIC_BASE_URL` set; mark-paid link opens and marks the settlement paid
      (`status=paid` in `settlements`)
- [x] `ENABLE_TEST_ROUTE` empty
- [ ] `npm test` still passes — `test/invariants.test.js` and
      `test/vercel.test.js` pass; the rest of `npm test` has pre-existing
      `node:sqlite` placeholder failures on Node 22.17 in this environment

## Open decisions before building

1. **Inbound mail path:** Option A (Cloudflare relay to Vercel) or Option B
   (inbound-mail provider). A is less new trust and keeps `mx.cloudflare.net`;
   B removes Cloudflare from the mail path.
2. **Database provider:** SQLite over HTTP is the low-change choice; Postgres
   needs SQL adaptation.
3. **Dashboard protection on Vercel:** how `/paid/<token>` is exempted.
4. **Repo layout:** keep the Cloudflare Worker files untouched; add Vercel
   entry points under `api/` and a `vercel.json`. `wrangler.toml` and
   `src/worker.js` stay valid for the Cloudflare deployment.

## What this option does not change

- The tool still holds no funds, no keys and no spending authority.
- No destination address enters the repo or the new code.
- One receipt, one address, for ever; allocate last; fail closed; settle on the
  total charged — all enforced by the existing code and tests.
