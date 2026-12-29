/**
 * store/checks — D1 adapter for deferred settlement.
 *
 * An advance notice ("we will withdraw $258.34 on 12/1") cannot settle when it
 * arrives, six days early. It writes a row here, and the daily cron presents the
 * payment request ON the stated date.
 *
 * Never throws. A database failure comes back as `{ok: false, reason}` and the
 * caller carries on — a missed check costs a late notification, never a wrong
 * payment.
 */

/**
 * When to ask about a charge the biller said it would take on `isoDate`.
 *
 * The stated date itself. An earlier design asked the day after, on the theory
 * that the ACH needs a day to post — but that is the wrong trade, because the
 * request now REPEATS daily until it is marked paid. Asking on the day means a
 * charge that posted in the morning is settled the same day; one that has not
 * posted yet is simply declined and asked again tomorrow, which costs nothing.
 * Asking a day late, by contrast, could never be made earlier.
 *
 * The notification is explicit that "not there yet" means do not pay.
 *
 * @returns {string|null} YYYY-MM-DD, or null if the input is not an ISO date
 */
export function dueOnFor(isoDate) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || '')) ? String(isoDate) : null;
}

/**
 * Identity of one advance notice, for idempotency.
 *
 * Deliberately composite, like the settlement dedupe key: an advance notice
 * carries no confirmation id, so the only thing that distinguishes one charge
 * from the next is which bill it is for, when it is due, and how much.
 */
export function noticeKeyFor({ routeId, recipientEmail, scheduledDate, cents }) {
  if (!routeId || !scheduledDate || !Number.isFinite(cents)) return null;
  return [routeId, recipientEmail || 'unknown', scheduledDate, cents].join(':');
}

/**
 * Record a check for an advance notice. Idempotent: a re-delivered notice hits
 * the UNIQUE(notice_key) index and is reported as `duplicate`, not an error.
 *
 * @returns {Promise<{ok: true, scheduled: boolean, dueOn: string, noticeKey: string,
 *                    duplicate?: boolean}
 *                 | {ok: false, reason: string}>}
 */
export async function scheduleCheck(db, input = {}, deps = {}) {
  if (!db) return { ok: false, reason: 'no_d1_binding' };
  const { routeId, recipientEmail = null, billId = null, cents, scheduledDate } = input;
  const dueOn = dueOnFor(scheduledDate);
  const noticeKey = noticeKeyFor({ routeId, recipientEmail, scheduledDate, cents });
  if (!dueOn || !noticeKey) return { ok: false, reason: 'incomplete_notice' };

  const now = (deps.now ? deps.now() : new Date()).toISOString();
  try {
    const existing = await db
      .prepare('SELECT id, due_on, status FROM scheduled_checks WHERE notice_key = ?1')
      .bind(noticeKey)
      .first();
    if (existing) {
      return { ok: true, scheduled: false, duplicate: true, dueOn: existing.due_on, noticeKey };
    }
    await db
      .prepare(
        `INSERT INTO scheduled_checks
           (notice_key, route_id, recipient_email, bill_id, cents, scheduled_date, due_on, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
      )
      .bind(noticeKey, routeId, recipientEmail, billId, cents, scheduledDate, dueOn, now)
      .run();
    return { ok: true, scheduled: true, dueOn, noticeKey };
  } catch (err) {
    const message = String((err && err.message) || err);
    // Lost a race with a concurrent delivery of the same notice. Not an error:
    // the row exists, which is the outcome we wanted.
    if (/UNIQUE/i.test(message)) {
      return { ok: true, scheduled: false, duplicate: true, dueOn, noticeKey };
    }
    return { ok: false, reason: `d1_error:${message}` };
  }
}

/**
 * Pending checks whose day has come, the stated date included. Overdue ones are
 * returned too, so a missed cron run catches up rather than skipping a month.
 */
export async function dueChecks(db, today, { limit = 25 } = {}) {
  if (!db) return { ok: false, reason: 'no_d1_binding', rows: [] };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(today || ''))) {
    return { ok: false, reason: 'bad_today', rows: [] };
  }
  try {
    const { results } = await db
      .prepare(
        `SELECT * FROM scheduled_checks
          WHERE status = 'pending' AND due_on <= ?1
          ORDER BY due_on, id LIMIT ?2`,
      )
      .bind(today, limit)
      .all();
    return { ok: true, rows: results || [] };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err), rows: [] };
  }
}

/**
 * Mark a check done, or record a failed attempt.
 *
 * A check is only marked `fired` once the notification actually went out. If it
 * failed, the row stays `pending` so tomorrow's run retries — the address
 * allocation is keyed on the check id, so a retry re-presents the SAME address
 * rather than consuming another.
 *
 * After `maxAttempts` it is `abandoned`, so an unfixable check stops nagging
 * daily for ever. It stays visible on the dashboard.
 */
export async function markChecked(db, id, { fired, error = null, now = null, maxAttempts = 10 } = {}) {
  if (!db) return { ok: false, reason: 'no_d1_binding' };
  const stamp = now || new Date().toISOString();
  try {
    if (fired) {
      await db
        .prepare(
          `UPDATE scheduled_checks
              SET status = 'fired', fired_at = ?2, attempts = attempts + 1, last_error = NULL
            WHERE id = ?1`,
        )
        .bind(id, stamp)
        .run();
      return { ok: true, status: 'fired' };
    }
    const row = await db
      .prepare(
        `UPDATE scheduled_checks
            SET attempts = attempts + 1,
                last_error = ?2,
                status = CASE WHEN attempts + 1 >= ?3 THEN 'abandoned' ELSE 'pending' END
          WHERE id = ?1
        RETURNING status, attempts`,
      )
      .bind(id, error ? String(error).slice(0, 300) : null, maxAttempts)
      .first();
    return { ok: true, status: row?.status ?? 'pending', attempts: Number(row?.attempts ?? 0) };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/** Read-only view for the dashboard. */
export async function listChecks(db, { limit = 50 } = {}) {
  if (!db) return { ok: false, reason: 'no_d1_binding', rows: [] };
  try {
    const { results } = await db
      .prepare(
        `SELECT * FROM scheduled_checks
          ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'abandoned' THEN 1 ELSE 2 END,
                   due_on DESC, id DESC
          LIMIT ?1`,
      )
      .bind(Math.min(Math.max(Number(limit) || 50, 1), 200))
      .all();
    return { ok: true, rows: results || [] };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err), rows: [] };
  }
}
