/**
 * Cloudflare Worker entry point.
 *
 * Holds no key and no spending authority. The worst a full compromise can do is
 * present a wrong payment request, which the human then declines.
 *
 * Two independent surfaces:
 *  - email(): invoked by Email Routing, NOT over HTTP. Cloudflare Access cannot
 *    see or block it, so putting the dashboard behind Zero Trust never affects
 *    mail delivery.
 *  - fetch(): the dashboard and /cron/run, which Access protects, plus
 *    /paid/<token>, which the Worker's own gate skips so that Access alone
 *    decides — see the note on that route below.
 */
import { handleIncomingEmail } from './ingest/handler.js';
import { appendEvent, listEvents, diagnoseBinding } from './store/events.js';
import { listBills } from './store/bills.js';
import { listChecks } from './store/checks.js';
import { listSettlements } from './store/settlements.js';
import { runDueChecks } from './settle/due.js';
import { runReminders } from './settle/reminders.js';
import { handlePaid } from './web/paid.js';
import { renderDashboard } from './web/dashboard.js';

const log = (event, detail) => console.log(JSON.stringify({ event, detail }));

/**
 * Belt-and-braces check that a request came through Cloudflare Access.
 *
 * This is NOT cryptographic verification of the Access JWT — it only asserts the
 * header is present. The real controls are the Access policy itself and
 * `workers_dev = false`, which removes the unprotected *.workers.dev hostname
 * through which these headers could be forged. Enable with REQUIRE_ACCESS=1.
 */
function accessGate(request, env) {
  const required = String(env.REQUIRE_ACCESS || '').toLowerCase();
  if (!['1', 'true', 'yes'].includes(required)) return null;
  const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!jwt) {
    return new Response('Forbidden: this endpoint must be reached through Cloudflare Access.', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // /paid/<token> is exempt from the Worker's own REQUIRE_ACCESS check, so
    // that whether it sits behind Cloudflare Access is purely a deployment
    // decision and switching costs no code change.
    //
    // An Access application covers its whole hostname by default, so in
    // practice this path usually IS protected, and the capability token is a
    // second factor rather than the only one. Adding a more specific Bypass
    // application for the path turns it into one tap from a notification, with
    // the token alone — see docs/deployment.md, "Decide what happens to the
    // mark-paid link".
    //
    // Either way, what the token permits is tiny: flip one settlement's paid
    // state and attach a transaction id. It cannot read another settlement,
    // reach the dashboard, or move money. See src/web/paid.js.
    if (url.pathname.startsWith('/paid/')) {
      return handlePaid(request, url, env.DB ?? null);
    }

    const denied = accessGate(request, env);
    if (denied) return denied;

    if (url.pathname === '/' && request.method === 'GET') {
      const limit = Number(url.searchParams.get('limit')) || 100;
      const binding = diagnoseBinding(env);
      const { ok, reason, rows } = binding.ok
        ? await listEvents(env.DB, { limit })
        : { ok: false, reason: binding.reason, rows: [] };
      // Address runway per bill. Read-only, like everything else here: running
      // out is the one failure that stops settlement completely, so it has to be
      // visible before the next bill arrives rather than after.
      const bills = binding.ok ? (await listBills(env.DB)).rows : [];
      // Deferred settlements, pending first: an advance-notice bill is only
      // half-settled until its check fires, and a stuck one is invisible
      // otherwise.
      const checks = binding.ok ? (await listChecks(env.DB)).rows : [];
      // Payment requests and whether they were marked paid. Tokens are not
      // selected by listSettlements, so no live capability reaches this page.
      const settlements = binding.ok ? (await listSettlements(env.DB)).rows : [];
      const html = renderDashboard({
        rows,
        bills,
        checks,
        settlements,
        dbOk: ok,
        dbReason: reason,
        env,
      });
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }

    // Run the cron now, instead of waiting for 09:00.
    //
    // Behind Cloudflare Access, like the dashboard — this is an operator
    // action, not something a notification links to.
    //
    // Pressing the button ALWAYS produces the notification. The reminder pass
    // runs forced, so it ignores "already notified today" and re-sends every
    // unpaid request; otherwise a second press reported zeroes and did nothing
    // visible, which makes a manual trigger useless for seeing what a
    // notification actually looks like.
    //
    // Forced resends deliberately leave the schedule alone: they do not advance
    // the reminder counter and do not move `last_notified_on`, so the button
    // cannot expire a settlement or skip tomorrow's reminder. They re-send from
    // the stored settlement rather than re-quoting, so the amount on the phone
    // always matches the amount on file.
    //
    // GET shows a confirmation page rather than firing, because a GET that
    // sends notifications would go off on a link preview or a browser prefetch.
    // POST does the work.
    if (url.pathname === '/cron/run') {
      if (request.method === 'GET') {
        return new Response(
          `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Run cron now</title>
<style>body{margin:0;padding:32px 20px;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;background:#fff;color:#1f2328}
@media(prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}}
.w{max-width:460px;margin:0 auto}h1{font-size:19px;margin:0 0 8px}p{color:#59636e;font-size:14px}
button{margin-top:14px;padding:12px 18px;font-size:15px;font-weight:600;border-radius:8px;border:0;background:#0969da;color:#fff;cursor:pointer}</style>
<div class="w"><h1>Run the scheduled job now</h1>
<p>Fires any payment request whose date has arrived, then <strong>re-sends the notification
for everything still unpaid</strong> &mdash; every time, not once a day.</p>
<p>Safe to press repeatedly. A resend does not count against the reminder limit, does not
skip tomorrow&rsquo;s scheduled reminder, and re-sends the amount already on file rather
than re-pricing it.</p>
<form method="post"><button type="submit">Run now</button></form></div>`,
          { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
        );
      }
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
      }
      const due = await runDueChecks(env, { log });
      // Forced: a button press must always show you the notification.
      const resent = await runReminders(env, { log, force: true });
      const summary = {
        today: due.today ?? resent.today ?? null,
        checksFired: due.fired,
        checksFailed: due.failed,
        // "resent" rather than "remindersSent": these do not count against the
        // reminder cap and do not touch the daily schedule.
        resent: resent.sent,
        resendFailed: resent.failed,
        // Notifications switched off by configuration, not broken.
        notifierDisabled: (due.skipped ?? 0) + (resent.skipped ?? 0) > 0 || undefined,
        reason: due.reason ?? resent.reason ?? null,
      };
      log('cron_manual', summary);
      return new Response(`${JSON.stringify(summary, null, 2)}\n`, {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    if (url.pathname === '/healthz') {
      return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
    }

    return new Response('Not found', { status: 404 });
  },

  /**
   * Cron. Publishes the payment request for any advance-notice charge whose
   * stated date has passed, telling the btc_payer to confirm in the biller's
   * portal before paying.
   *
   * Like email(), this is not an HTTP surface, so Cloudflare Access neither
   * sees nor blocks it.
   */
  async scheduled(event, env, ctx) {
    // Two jobs, in this order. Firing a due check OPENS a settlement whose
    // first notification is the request itself, and openSettlement stamps
    // today as its last notified date — so a check fired this morning cannot
    // also be reminded about this morning.
    const due = await runDueChecks(env, { log });
    const reminders = await runReminders(env, { log });
    log('cron', {
      cron: event?.cron ?? null,
      today: due.today ?? reminders.today ?? null,
      checksFired: due.fired,
      checksFailed: due.failed,
      checksSkipped: due.skipped,
      remindersSent: reminders.sent,
      remindersFailed: reminders.failed,
      remindersSkipped: reminders.skipped,
      reason: due.reason ?? reminders.reason ?? null,
    });
    return { due, reminders };
  },

  async email(message, env, ctx) {
    const result = await handleIncomingEmail(message, env, {
      log,
      // Append-only audit log. Written last, so it captures the notification and
      // archive outcomes too. A failure here never affects the decision.
      events: { append: (r) => appendEvent(env.DB, r, env) },
    });
    return result;
  },
};
