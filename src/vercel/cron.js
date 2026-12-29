/**
 * Vercel cron route.
 *
 * Vercel Cron calls this path on a schedule and sends
 * `Authorization: Bearer <CRON_SECRET>`. The work is the same two steps as the
 * Worker's `scheduled()` handler, in the same order: fire due checks first,
 * then send reminders. A check fired this morning opens a settlement stamped
 * today, so it cannot also be reminded about today.
 *
 * Fail closed: with no CRON_SECRET configured the route refuses every request,
 * and any wrong or missing bearer token is a 401. `vercel.json` owns the
 * schedule (`0 17 * * *`, the same UTC reasoning as wrangler.toml).
 */
import { runDueChecks } from '../settle/due.js';
import { runReminders } from '../settle/reminders.js';
import { bearerMatches } from './secret.js';

function json(value, status = 200) {
  return new Response(`${JSON.stringify(value, null, 2)}\n`, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export async function handleVercelCron(request, env = {}, deps = {}) {
  const secret = String(env.CRON_SECRET ?? '').trim();
  if (!secret) return json({ error: 'cron_not_configured' }, 503);
  if (!['GET', 'POST'].includes(request.method)) {
    return new Response('Method not allowed', {
      status: 405,
      headers: { Allow: 'GET, POST' },
    });
  }
  if (!bearerMatches(request, secret)) return json({ error: 'unauthorized' }, 401);

  const log = deps.log || ((event, detail) => console.log(JSON.stringify({ event, detail })));
  const due = await runDueChecks(env, { ...deps, log });
  const reminders = await runReminders(env, { ...deps, log });
  const summary = {
    today: due.today ?? reminders.today ?? null,
    checksFired: due.fired,
    checksFailed: due.failed,
    checksSkipped: due.skipped,
    remindersSent: reminders.sent,
    remindersFailed: reminders.failed,
    remindersSkipped: reminders.skipped,
    reason: due.reason ?? reminders.reason ?? null,
  };
  log('cron', summary);
  return json(summary);
}
