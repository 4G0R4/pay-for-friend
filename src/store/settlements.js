/**
 * store/settlements — D1 adapter for "has the btc_payer paid?".
 *
 * The system can present a payment request but cannot see the blockchain, so
 * the btc_payer closes the loop by opening a link. This stores that state and
 * the reminder schedule.
 *
 * Never throws. A database failure comes back as `{ok: false, reason}`; the
 * worst case is a reminder that does not fire, never a wrong payment.
 */

const NO_DB = { ok: false, reason: 'no_d1_binding' };

/** How many daily reminders before a settlement stops nagging. */
export const DEFAULT_MAX_REMINDERS = 14;

export const SETTLEMENT_STATUS = Object.freeze({
  UNPAID: 'unpaid',
  PAID: 'paid',
  CANCELLED: 'cancelled', // explicitly not paid; stop asking
  EXPIRED: 'expired', // ran out of reminders
});

/**
 * 32 bytes of CSPRNG as URL-safe base64.
 *
 * This is the only authentication on the mark-paid link, so it must be
 * unguessable: 256 bits, from crypto.getRandomValues, never a timestamp or a
 * hash of anything knowable.
 */
export function mintToken(randomValues = (a) => crypto.getRandomValues(a)) {
  const bytes = randomValues(new Uint8Array(32));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Tokens only ever look like this; anything else is rejected without a query. */
export function isTokenShaped(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{32,64}$/.test(token);
}

function intFromEnv(value, fallback) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

export function maxReminders(env = {}) {
  return intFromEnv(env.MAX_PAYMENT_REMINDERS, DEFAULT_MAX_REMINDERS);
}

/**
 * Open a settlement for a payment request, or return the existing one.
 *
 * Idempotent on `settle_key`: a re-delivered receipt, or a check re-fired after
 * a failed notification, must reuse the same settlement and the same token.
 * Minting a second would mean two live mark-paid links for one charge.
 *
 * @returns {Promise<{ok: true, settlement: object, created: boolean}|{ok: false, reason: string}>}
 */
export async function openSettlement(db, input = {}, deps = {}) {
  if (!db) return NO_DB;
  const {
    settleKey,
    source,
    routeId,
    billId = null,
    cents,
    sats,
    rateUsd = null,
    rateSource = null,
    address,
    addressPosition = null,
    uri,
    confirmationId = null,
    chargedOn = null,
    rail = 'onchain',
  } = input;

  if (!settleKey || !source || !routeId || !address || !uri) {
    return { ok: false, reason: 'incomplete_settlement' };
  }
  if (!Number.isFinite(cents) || !Number.isFinite(sats)) {
    return { ok: false, reason: 'incomplete_settlement' };
  }

  const now = (deps.now ? deps.now() : new Date()).toISOString();
  const today = now.slice(0, 10);

  try {
    const existing = await db
      .prepare('SELECT * FROM settlements WHERE settle_key = ?1')
      .bind(settleKey)
      .first();
    if (existing) return { ok: true, settlement: existing, created: false };

    const token = deps.mintToken ? deps.mintToken() : mintToken();
    await db
      .prepare(
        `INSERT INTO settlements
           (settle_key, token, source, route_id, bill_id, cents, sats, rate_usd, rate_source,
            address, address_position, uri, confirmation_id, charged_on, rail,
            status, reminders, last_notified_on, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,'unpaid',0,?16,?17)`,
      )
      .bind(
        settleKey,
        token,
        source,
        routeId,
        billId,
        cents,
        sats,
        rateUsd,
        rateSource,
        address,
        addressPosition,
        uri,
        confirmationId,
        chargedOn,
        rail === 'lightning' ? 'lightning' : 'onchain',
        // The request itself counts as today's notification, so the first
        // reminder is tomorrow rather than minutes later.
        today,
        now,
      )
      .run();

    const settlement = await db
      .prepare('SELECT * FROM settlements WHERE settle_key = ?1')
      .bind(settleKey)
      .first();
    return { ok: true, settlement, created: true };
  } catch (err) {
    const message = String((err && err.message) || err);
    if (/UNIQUE/i.test(message)) {
      const existing = await db
        .prepare('SELECT * FROM settlements WHERE settle_key = ?1')
        .bind(settleKey)
        .first();
      if (existing) return { ok: true, settlement: existing, created: false };
    }
    return { ok: false, reason: `d1_error:${message}` };
  }
}

/** Look a settlement up by its capability token. */
export async function settlementByToken(db, token) {
  if (!db) return NO_DB;
  // Rejected on shape before it reaches the database: a token is the only
  // authentication here, so a malformed one is not worth a query.
  if (!isTokenShaped(token)) return { ok: false, reason: 'bad_token' };
  try {
    const row = await db
      .prepare('SELECT * FROM settlements WHERE token = ?1')
      .bind(token)
      .first();
    return row ? { ok: true, settlement: row } : { ok: false, reason: 'unknown_token' };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/**
 * Mark paid. Idempotent: opening the link twice does not move `paid_at`.
 *
 * Deliberately does NOT require a txid. The point is one tap from a phone; a
 * txid can be attached afterwards, or never.
 */
export async function markPaid(db, token, { txid = null, now = null } = {}) {
  if (!db) return NO_DB;
  if (!isTokenShaped(token)) return { ok: false, reason: 'bad_token' };
  const stamp = now || new Date().toISOString();
  try {
    const row = await db
      .prepare(
        `UPDATE settlements
            SET status = 'paid',
                paid_at = COALESCE(paid_at, ?2),
                txid = COALESCE(?3, txid)
          WHERE token = ?1
        RETURNING *`,
      )
      .bind(token, stamp, txid)
      .first();
    return row ? { ok: true, settlement: row } : { ok: false, reason: 'unknown_token' };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/**
 * Undo. Exists because the mark-paid link acts on a GET, and a link scanner or
 * a mistaken tap can therefore mark something paid that was not.
 */
export async function markUnpaid(db, token) {
  if (!db) return NO_DB;
  if (!isTokenShaped(token)) return { ok: false, reason: 'bad_token' };
  try {
    const row = await db
      .prepare(
        `UPDATE settlements
            SET status = 'unpaid', paid_at = NULL, reminders = 0, last_notified_on = NULL
          WHERE token = ?1
        RETURNING *`,
      )
      .bind(token)
      .first();
    return row ? { ok: true, settlement: row } : { ok: false, reason: 'unknown_token' };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/**
 * Stop asking, without claiming it was paid.
 *
 * The honest answer when a charge never cleared: the btc_payer owes nothing, so
 * neither "paid" nor an endless daily reminder is right.
 */
export async function cancelSettlement(db, token) {
  if (!db) return NO_DB;
  if (!isTokenShaped(token)) return { ok: false, reason: 'bad_token' };
  try {
    const row = await db
      .prepare(
        `UPDATE settlements SET status = 'cancelled', paid_at = NULL WHERE token = ?1 RETURNING *`,
      )
      .bind(token)
      .first();
    return row ? { ok: true, settlement: row } : { ok: false, reason: 'unknown_token' };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/** Attach or replace the bitcoin transaction id. */
export async function attachTxid(db, token, txid) {
  if (!db) return NO_DB;
  if (!isTokenShaped(token)) return { ok: false, reason: 'bad_token' };
  const clean = String(txid ?? '').trim().toLowerCase();
  // A bitcoin txid is 32 bytes of hex. Validated rather than stored as typed:
  // a mistyped one is worse than none, because it looks like proof.
  if (!/^[0-9a-f]{64}$/.test(clean)) return { ok: false, reason: 'txid_not_64_hex' };
  try {
    const row = await db
      .prepare('UPDATE settlements SET txid = ?2 WHERE token = ?1 RETURNING *')
      .bind(token, clean)
      .first();
    return row ? { ok: true, settlement: row } : { ok: false, reason: 'unknown_token' };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/**
 * Unpaid settlements that have not been asked about today.
 *
 * Reaching the reminder cap flips the row to `expired` rather than nagging for
 * ever — a charge that never cleared would otherwise notify daily until the end
 * of time.
 */
export async function remindersDue(db, today, { limit = 25, cap = DEFAULT_MAX_REMINDERS } = {}) {
  if (!db) return { ok: false, reason: 'no_d1_binding', rows: [] };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(today || ''))) {
    return { ok: false, reason: 'bad_today', rows: [] };
  }
  try {
    const { results } = await db
      .prepare(
        `SELECT * FROM settlements
          WHERE status = 'unpaid'
            AND (last_notified_on IS NULL OR last_notified_on < ?1)
            AND reminders < ?2
          ORDER BY created_at LIMIT ?3`,
      )
      .bind(today, cap, limit)
      .all();
    return { ok: true, rows: results || [] };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err), rows: [] };
  }
}

/**
 * Every unpaid settlement, regardless of when it was last notified.
 *
 * For a FORCED run — an operator pressing "Run now" — where the whole point is
 * to see the notification again immediately. `remindersDue` deliberately skips
 * anything already notified today, which is right for a schedule and useless
 * for a button.
 *
 * `expired` and `cancelled` rows are excluded: both were deliberately given up
 * on, and resurrecting them on a manual run would be a surprise.
 */
export async function unpaidSettlements(db, { limit = 25 } = {}) {
  if (!db) return { ok: false, reason: 'no_d1_binding', rows: [] };
  try {
    const { results } = await db
      .prepare(
        `SELECT * FROM settlements WHERE status = 'unpaid' ORDER BY created_at LIMIT ?1`,
      )
      .bind(limit)
      .all();
    return { ok: true, rows: results || [] };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err), rows: [] };
  }
}

/**
 * Record that a reminder went out, or that it could not.
 *
 * Only a delivered reminder advances the counter and the date. A failed send
 * leaves the row untouched so the next run retries, exactly like the scheduled
 * checks.
 */
export async function recordReminder(db, id, { notified, today, cap = DEFAULT_MAX_REMINDERS } = {}) {
  if (!db) return NO_DB;
  if (!notified) return { ok: true, status: 'unpaid', skipped: true };
  try {
    const row = await db
      .prepare(
        `UPDATE settlements
            SET reminders = reminders + 1,
                last_notified_on = ?2,
                status = CASE WHEN reminders + 1 >= ?3 THEN 'expired' ELSE status END
          WHERE id = ?1
        RETURNING status, reminders`,
      )
      .bind(id, today, cap)
      .first();
    return { ok: true, status: row?.status ?? 'unpaid', reminders: Number(row?.reminders ?? 0) };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/**
 * Replace a Lightning settlement's invoice.
 *
 * A BOLT11 invoice expires, so a reminder cannot re-send the stored one the way
 * the on-chain path does. The frozen part is `sats`; the invoice is refreshed
 * for that same amount on every send, and recorded here so the dashboard and
 * the audit trail reflect what was last actually offered.
 */
export async function updateInvoice(db, id, uri) {
  if (!db) return NO_DB;
  if (typeof uri !== 'string' || !uri.startsWith('lightning:')) {
    return { ok: false, reason: 'not_a_lightning_uri' };
  }
  try {
    await db.prepare('UPDATE settlements SET uri = ?2 WHERE id = ?1').bind(id, uri).run();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/** Read-only view for the dashboard, newest first. */
export async function listSettlements(db, { limit = 50 } = {}) {
  if (!db) return { ok: false, reason: 'no_d1_binding', rows: [] };
  try {
    const { results } = await db
      .prepare(
        `SELECT id, settle_key, source, route_id, bill_id, cents, sats, rate_usd, rate_source,
                address, address_position, confirmation_id, charged_on, rail, status, txid, paid_at,
                reminders, last_notified_on, created_at
           FROM settlements ORDER BY id DESC LIMIT ?1`,
      )
      .bind(Math.min(Math.max(Number(limit) || 50, 1), 200))
      .all();
    // NOTE: `token` and `uri` are deliberately not selected. The dashboard must
    // never render a live capability token.
    return { ok: true, rows: results || [] };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err), rows: [] };
  }
}
