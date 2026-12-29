forked from https://gitlab.com/sovereign-individuals/pay-for-friend

# pay-for-a-friend

A simple tool to automate paying bills with Bitcoin: Your friend's bank account 
pays your PG&E bill. You send your friend the same amount in bitcoin.

You have a bill to pay every month anyway; your friend wants to buy a little
bitcoin every month. This tool connects the two, without either of you touching
an exchange. Peer-to-peer as it was meant to be.

## How it works

Set it up once: enrol your friend's bank details (or their card, for about 3%
more in fees) in the biller's own autopay, and forward the biller's receipt
emails to this tool.

Then, every month:

1. The biller charges your friend and emails a receipt.
2. The tool reads the receipt and converts the exact amount into bitcoin at the
   price when the email arrives.
3. Your phone gets a notification with the payment request already prepared.
4. You tap it, your own Bitcoin or Lightning wallet opens, and you confirm.

Your bill is paid, and your friend has some sats that never went through a
centralized exchange.

Some billers only warn you in advance and never confirm the charge landed.
Those settle in two phases: a heads-up when the notice arrives, then a payment
request on the stated date, telling you to check the biller's own portal before
paying.

## What it will and will not do

This is deliberately not fully automated. The tool does the tedious part and
then stops, because it was built never to control any funds:

- **It holds no money.** No custody, ever.
- **It holds no keys and no spending authority.** It *requests* a payment; you
  approve it in your own wallet.
- **It cannot create or alter a destination address.** Addresses are loaded by a
  human and only ever read.
- **It never logs into a biller's website.** The recurring charge lives in the
  biller's own autopay.

The first three are enforced mechanically rather than promised:
`test/invariants.test.js` fails the build if any signing library, private-key
vocabulary, or address-writing SQL enters `src/`.

### What an attacker could still do

Worth being plain about. If someone compromised your deployment, they could
send you a **fake notification asking you to pay their address instead** — so
check the destination before you confirm, the same way you would any payment.
They could also read the forwarded bill emails, which carry your name, address
and account details.

What they could not do is take any funds. There is nothing here to steal from.

**Also missing:** nothing watches the blockchain. "Paid" is your own word,
optionally with a transaction id attached — not a verified fact.

## Getting started

You need your own domain on Cloudflare — the tool receives mail through
Cloudflare Email Routing, which takes over MX for the whole domain.

**[docs/deployment.md](docs/deployment.md)** — one-time setup: Cloudflare Email
Routing, the database, notifications, and putting the dashboard behind Access.

**[docs/deployment-vercel.md](docs/deployment-vercel.md)** — the second
deployment option on Vercel (functions, cron, webhook and database adapter
built; inbound relay and bill loader still to do). The Cloudflare deployment
stays.

**[docs/operations.md](docs/operations.md)** — day-to-day: getting notifications
on your phone with the ntfy app, adding a bill and its bitcoin addresses,
marking a payment paid, and replaying a receipt to see what the tool makes of
it.

## Adding an email template

One file per biller lives in [`src/parse/billers/`](src/parse/billers/), paired
with its pinned sender identity in
[`src/registry/routes.js`](src/registry/routes.js). Together those two are the
list of what is currently supported.

Adding one is a new file and a new route. Nothing in shared code changes.

1. Save a real receipt to `data/emails/<biller>.eml` and **sanitize it** —
   replace the real name, address and account numbers with the fixture persona.
2. Write `src/parse/billers/<biller>.js`, exporting `id` and a `parse()` that
   returns either the extracted facts or a refusal. Refuse rather than guess: a
   wrong number here becomes a wrong amount of bitcoin.
3. Register it in `src/parse/billers/index.js`.
4. Add a route to `src/registry/routes.js` pinning the sender's address, domain
   and DKIM signing domains.
5. Add a golden test to `test/parse.golden.test.js` asserting the exact facts.

Then watch the whole pipeline run against it, without deploying or touching the
real database:

```sh
node scripts/replay.mjs data/emails/<biller>.eml --authserv mx.google.com
```

The full version of this, including what a parser must do when a biller sends
mail that *isn't* a receipt, is in [AGENTS.md](AGENTS.md#adding-a-biller).

## Development

```sh
npm install
npm test        # 481 tests across 23 files — no network, nothing deployed
```

Pull requests are welcome, and **new biller templates most of all** — each one
is a self-contained file plus a route, and every one makes this useful to
somebody else. Fixes to the parsers, the wallet handling, or the docs are just
as appreciated.

**If you are working with an AI agent, point it at [AGENTS.md](AGENTS.md)
first.** It carries what the code alone will not tell it: which paths must fail
closed and why, which tests are the specification rather than a formality, and
the handful of decisions that look like bugs but are deliberate.

Two house rules, for humans and agents alike:

- **Never commit a bitcoin address.** They live in the database, loaded by a
  human with `scripts/add-bill.mjs`.
- **Sanitize every email fixture** before it goes in `data/emails/`. Real
  receipts carry full names, addresses and masked bank details.

## License

[MIT](LICENSE).

This software is provided as is, with no warranty. It composes payment
requests; it cannot move money. Check the amount and the destination before you
approve anything in your wallet.
