# How to deploy

First-time setup, start to finish. Recurring tasks are in
[operations.md](operations.md).

> This is the Cloudflare deployment. A second deployment option on Vercel is
> planned but not built yet — see [deployment-vercel.md](deployment-vercel.md).

**You need a domain of your own**, already added to Cloudflare as a zone.
There is no shared or hosted version of this — the tool receives mail through
Cloudflare Email Routing, which only works on a domain you control.

Throughout this walkthrough, `<your-domain>` means that domain and
`john.smith@gmail.com` means the inbox where biller mail currently arrives.
Substitute both.

## Prerequisites

- A Cloudflare account with **your domain already added as a zone**.
- Node 18+ (Node 22.5+ to run the full test suite).

> [!WARNING]
> **Email Routing takes over MX for the whole domain.** Enabling it adds MX plus
> SPF and DKIM TXT records to the **root** domain, and it is configured
> per-domain — there is no subdomain-only mode. If that domain already receives
> mail anywhere else (Google Workspace, Fastmail, …), enabling Email Routing
> **will break existing delivery**. Use a domain you do not receive mail on.

## Step 1 — Deploy the Worker

```sh
npm install
npx wrangler login          # opens a browser; once per machine
npx wrangler deploy
```

Deploy before touching Email Routing: the routing rule needs a Worker to point
at. Leave the vars empty for now — with `TRUSTED_AUTHSERV_IDS` unset every
completed receipt is `held`, which is the intended fail-closed default until
step 7.

## Step 2 — Enable Email Routing

Dashboard → `<your-domain>` → **Email** → **Email Routing** → *Get started*.
Accept the DNS records it offers. Propagation is usually minutes; Cloudflare
allows up to 24 hours.

## Step 3 — Verify your inbox as a destination

**Email Routing → Destination addresses → Add** → `john.smith@gmail.com`, then
click the link in the confirmation email.

> [!IMPORTANT]
> Required for `ARCHIVE_TO`. Cloudflare disables routing rules until the
> destination address is validated, so an unverified address means no archive
> copy. The Worker catches that failure and logs `archiveError` rather than
> losing the decision, so it is recoverable, not destructive.

## Step 4 — Create the address, pointed at your inbox *for now*

**Email Routing → Routing rules → Create address**:

| Field | Value |
|---|---|
| Custom address | `bills@<your-domain>` |
| Action | **Send to an email** |
| Destination | `john.smith@gmail.com` |

Pointing at your inbox first is deliberate — step 5 needs to receive a
verification code at this address, and a Worker would swallow it.

## Step 5 — Get biller mail flowing into that address

**Option A — change the address at the biller. Preferred.**

Set `bills@<your-domain>` as the billing-notification address at the biller
itself. Mail is then *delivered* straight to Cloudflare with its original DKIM
signature intact, which is the only path that reliably produces `trigger`.
Whether a biller allows a notification address separate from the account email
varies.

**Option B — forward from Gmail.** Works without the biller's cooperation; see
the DKIM caveat in step 8.

1. **Gmail → Settings → Forwarding and POP/IMAP → Add a forwarding address** →
   `bills@<your-domain>`. Gmail emails a confirmation code, which reaches you
   via the step-4 rule. Confirm it.

2. **Gmail → Settings → Filters and Blocked Addresses → Create a new filter** —
   forward only what matters rather than your whole mailbox:

   | Field | Value |
   |---|---|
   | From | `scmu@utilities.santacruzca.gov OR donotreply@billpay.pge.com OR no-reply@email.sunrun.com OR info@wodifymail.com` |
   | Action | ☑ **Forward it to** `bills@<your-domain>` |

   Leave Gmail's blanket *"Forward a copy of incoming mail"* **off**. Unmatched
   senders are `ignored` and harmless, but a filter keeps the Worker clean.

> [!CAUTION]
> **Use the filter, never the Forward button.** Route matching is pinned on the
> header `From`. Gmail's *auto-forward* is a relay and preserves it, so the
> biller still matches. An *inline forward* builds a **new** message whose `From`
> is you — the biller's address survives only as quoted text — and always yields
> `no_matching_route`. Manually forwarding a saved `.eml` therefore tells you
> nothing about the parser; use [`scripts/replay.mjs`](operations.md#replay-a-saved-email).

Gmail filters apply to **newly arriving mail only**. Creating one forwards
nothing already in the inbox, so the next bill is the first real test.

## Step 6 — Switch the address to the Worker

**Email Routing → Routing rules** → edit `bills@<your-domain>` → change the
action from *Send to an email* to **Send to a Worker** → `pay-for-a-friend`.

If Gmail will not let you add the forwarding address because the Worker now
swallows the confirmation, that is handled: the confirmation link arrives as a
tappable notification on your phone instead. Failing that, point the rule back
at your inbox, confirm, and switch it again.

## Step 7 — Discover your authserv-id, then configure

This is the one value that cannot be known in advance: whatever **your own**
receiving MTA stamps into `Authentication-Results`. The Worker reports it.

```sh
npx wrangler tail --format pretty
```

Send **any** email to `bills@<your-domain>` — it need not be a biller
receipt, since `ignored` mail reports the id too — and read `observedAuthservId`
off the log line. This is the id **Cloudflare** stamps; any `mx.google.com` you
see inside a saved `.eml` is Google's, from an earlier hop.

Put it in `wrangler.toml` with your verified inbox and redeploy:

```toml
[vars]
TRUSTED_AUTHSERV_IDS = "mx.cloudflare.net"   # observed value for Email Routing
ARCHIVE_TO = "john.smith@gmail.com"
ENABLE_TEST_ROUTE = ""
```

For Cloudflare Email Routing the observed id is **`mx.cloudflare.net`**. Confirm
it from your own log rather than assuming — it is the kind of thing that changes
without notice.

```sh
npx wrangler deploy
```

These are plain vars, not secrets, so edit-and-redeploy is the normal path. The
dashboard equivalent is **Workers & Pages → pay-for-a-friend → Settings →
Variables**.

## Step 8 — Verify end to end

With `npx wrangler tail --format pretty` running, send mail to the address:

| What arrives | Expected outcome | Why |
|---|---|---|
| An ordinary email you compose | `ignored` / `no_matching_route` | The header `From` is you, not a pinned biller. Still proves routing → Worker → parse → classify → archive |
| A biller receipt relayed by your Gmail **filter** | `trigger`, or `held` if DKIM did not survive the hop | Auto-forward preserves the original `From`, so the route matches |
| A biller receipt **inline-forwarded** by hand | `ignored` / `no_matching_route` | The Forward button rewrites `From` to you |
| A receipt **delivered straight from the biller** | `trigger` with a `dedupeKey` | The only shape that may ever lead to a payment request |

A successful trigger looks like:

```json
{"outcome":"trigger","routeId":"scmu","cents":69711,
 "dedupeKey":"scmu:200734285107:2026-10-27:69711",
 "dkimPassedDomains":["mgi4.utilities.santacruzca.gov","mailgun.org"]}
```

### Does forwarding preserve DKIM?

Only a real receipt can answer this, so do not guess — send one and read
`dkimPassedDomains`. If the biller's signing domain is in that list, forwarding
preserved DKIM and you get `trigger`. If it is not, receipts sit at `held` with
`no_dkim_pass_for_pinned_domain` — correct, deliberate behaviour rather than a
bug. Your options then are Option A above, or approving those receipts by hand.

`gmail.com` passing while the biller's domain is absent is the signature of
exactly this problem.

## Step 9 — Create the database

```sh
npx wrangler d1 create pay-for-a-friend
```

Paste the printed `database_id` into `wrangler.toml` and uncomment the block:

```toml
[[d1_databases]]
binding = "DB"
database_name = "pay-for-a-friend"
database_id = "the-id-it-printed"
```

```sh
npx wrangler d1 migrations apply pay-for-a-friend --remote
npx wrangler deploy
```

Without the binding the Worker still handles mail and notifies normally, but
**no receipt can produce a payment request** — bills and addresses live in D1.
The dashboard says so rather than failing.

## Step 10 — Notifications (ntfy)

```toml
[vars]
NTFY_URL = "https://ntfy.sh/a-long-random-topic"
NTFY_TOKEN = ""          # optional; for protected or self-hosted topics
PUBLIC_BASE_URL = "https://<your-domain>"   # REQUIRED for the mark-paid link
```

Empty `NTFY_URL` disables notifications entirely. `PUBLIC_BASE_URL` must be
**https** and must be the custom-domain hostname, not `*.workers.dev`; unset or
plain http means notifications carry **no mark-paid link at all** rather than a
broken one — and then nothing can stop the daily reminders.

> [!WARNING]
> **On ntfy.sh the topic name is the password.** Anyone who knows it can read
> your notifications, publish to them, and open your mark-paid links. Use a long
> random topic, or a self-hosted instance with `NTFY_TOKEN`, before these carry
> real amounts.

> [!TIP]
> On the free ntfy.sh tier the message quota is **per visitor IP**, and a Worker
> egresses from shared Cloudflare addresses — so a quota can be exhausted by
> traffic that is not yours. If `http_429` appears in the dashboard's ntfy
> column, set `NTFY_TOKEN` to a token from an ntfy.sh account, which raises the
> limit and attributes usage to you rather than to the IP.

## Step 11 — Put the dashboard behind Cloudflare Access

> [!IMPORTANT]
> **Access cannot affect inbound mail.** It intercepts HTTP requests only. The
> Worker's `email()` handler is invoked by Email Routing internally, never over
> HTTP, so `bills@<your-domain>` keeps accepting mail no matter how strict
> the policy is. No exemption is needed.

### 1. Give the Worker a hostname in your zone

Access can only protect hostnames in a zone you own. **Workers & Pages →
pay-for-a-friend → Settings → Domains & Routes → Add → Custom domain** →
`<your-domain>`. Cloudflare creates the DNS record.

### 2. Make sure there is no unprotected copy

```toml
workers_dev = false      # already set in wrangler.toml
```

> [!WARNING]
> With `workers.dev` enabled, the dashboard is also served at
> `pay-for-a-friend.<your-subdomain>.workers.dev`, which Access **cannot**
> protect — an unauthenticated copy of your bill history, and a route through
> which the `Cf-Access-*` headers could simply be forged. Leave it off.

### 3. Create the Access application

**Zero Trust → Access → Applications → Add an application → Self-hosted**:

| Field | Value |
|---|---|
| Application name | `pay-for-a-friend` |
| Public hostname | `<your-domain>` |
| Policy action | **Allow** |
| Policy rule | Include → **Emails** → your address |

### 4. Decide what happens to the mark-paid link

By default the application covers the whole hostname, so it also protects
`/paid/<token>`. That is a reasonable choice and the one this deployment makes:
Zero Trust authenticates the btc_payer and the capability token becomes a second
factor rather than the only one.

The cost is one Access login per device before the first **Mark paid** tap;
after that a session cookie carries subsequent taps. Check the application's
*session duration* — with a monthly bill, a 24-hour session means logging in
every single time.

To skip the login entirely, add a **second**, more specific application.
Cloudflare matches the most specific path, so it wins for `/paid/*` while the
dashboard stays protected:

| Field | Value |
|---|---|
| Application name | `pay-for-a-friend — paid link` |
| Public hostname | `<your-domain>` **path** `paid` |
| Policy action | **Bypass** |
| Policy rule | Include → **Everyone** |

```sh
curl -s -o /dev/null -w "%{http_code}\n" https://<your-domain>/paid/x
```

`302` means Access is in front (the default). `404` means it reaches the Worker,
which rejected an unknown token — so the Bypass is active.

Either way the Worker exempts `/paid/` from its own `REQUIRE_ACCESS` check, so
the decision is entirely Access's and switching costs no code change.

### 5. Keep the in-Worker check on

```toml
REQUIRE_ACCESS = "1"
```

Requests without a `Cf-Access-Jwt-Assertion` header get a 403. This is **defence
in depth, not verification** — it checks the header is present, not that its
signature is valid. The real controls are the Access policy and step 2. Set
`REQUIRE_ACCESS = ""` to reach the dashboard without Access during local
development.

## Checklist

- [ ] Worker deployed
- [ ] Email Routing enabled; MX records live
- [ ] Inbox added **and verified** as a destination address
- [ ] `bills@…` routing rule points at the Worker
- [ ] Biller mail reaching the address (Option A or B)
- [ ] `TRUSTED_AUTHSERV_IDS` set from an observed log line
- [ ] `ARCHIVE_TO` set to the verified inbox
- [ ] D1 created, migrations applied, dashboard listing messages
- [ ] `NTFY_URL` set to a long random topic, and a test notification received
- [ ] `PUBLIC_BASE_URL` set to the https custom domain, and a mark-paid link opened once
- [ ] Worker on a custom domain; `workers_dev = false`
- [ ] Access application created and tested from a private window
- [ ] Mark-paid link decision made (protected or Bypassed), session duration sane
- [ ] A bill loaded with addresses from the proxy_payer — [operations.md](operations.md#load-a-bill-and-its-addresses)
- [ ] Notification tap confirmed to open the named wallet on the btc_payer's phone
- [ ] `SPREAD_FAVOURS` deliberately chosen, not inherited from the default
- [ ] Cron trigger live (`wrangler deploy` prints it)
- [ ] `ENABLE_TEST_ROUTE` empty, and any test bill deactivated
- [ ] One real receipt observed as `trigger` (or a known-why `held`)

## Troubleshooting setup

| Symptom | Cause |
|---|---|
| Nothing in `wrangler tail` | Routing rule not pointing at the Worker, or MX not yet propagated. Check **Email Routing → Routing rules** shows *Active* |
| Every receipt is `held` with `no_trusted_authserv_configured` | `TRUSTED_AUTHSERV_IDS` is still empty. Expected on first deploy — do step 7 |
| `held` with `untrusted_authserv_id` | The configured value does not match what your MTA stamps. Use `observedAuthservId` from the log, not a guess |
| `held` with `no_dkim_pass_for_pinned_domain` | Mail arrived forwarded rather than delivered, or the biller changed signing domain. Compare `dkimPassedDomains` against `dkim_domains` in `src/registry/routes.js` |
| Receipts arrive but always `held`, never `trigger` | Gmail forwarding did not preserve the biller's DKIM. Use an auto-forward filter, never the Forward button — or move the notification address to `bills@…` |
| `archiveError` in the log | `ARCHIVE_TO` is not a verified destination address. Do step 3 |
| A biller says it sent mail but there is no row at all | The Worker never received it. Check Email Routing's own activity log — a missing rule or unverified address is rejected before the Worker runs |
| Mail arrives but everything is `ignored` | Delivery works; the sender is not pinned. Compare the row's `header_from` against `from_addresses` in `src/registry/routes.js` |
| Dashboard says "No event log" | D1 is not bound. Do step 9 |
| Dashboard returns 403 | `REQUIRE_ACCESS = "1"` and the request did not come through Access |
| Dashboard reachable without signing in | `workers_dev` is still true, or no Access policy covers the hostname |
| Mail stopped arriving after enabling Access | Access does not touch email; look at Email Routing instead |
| Mail from a stranger produced a `trigger` | `ENABLE_TEST_ROUTE` is still on. Set it to `""` and redeploy |
