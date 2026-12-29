/**
 * store/events — append-only audit log.
 *
 * Scope note: this is the `audit` concern, not the settlement store. It offers
 * no dedupe and no exactly-once guarantee — `dedupe_key` is written for display
 * only. The settlement store that enforces exactly-once is not built yet.
 *
 * Never persists the raw message; only the extracted facts.
 */
import { routeById, routesFor } from '../registry/routes.js';

/**
 * Locate the D1 binding, and if it is present under the wrong name say so.
 *
 * Getting `binding = "DB"` wrong is easy and the symptom — an empty dashboard —
 * gives no clue, so name the actual mistake rather than reporting a generic
 * "not configured". We deliberately do NOT fall back to using the mis-named
 * binding: implicit resolution would hide a config error that should be fixed.
 */
export function diagnoseBinding(env = {}) {
  if (env.DB && typeof env.DB.prepare === 'function') return { ok: true, name: 'DB' };
  for (const [key, value] of Object.entries(env)) {
    if (value && typeof value.prepare === 'function') {
      return { ok: false, reason: `d1_binding_misnamed:${key}`, misnamed: key };
    }
  }
  return { ok: false, reason: 'no_d1_binding' };
}

const INSERT = `
INSERT INTO ingest_events (
  received_at, outcome, reason, route_id, parser_id, provider,
  envelope_from, envelope_to, recipients, message_id, size_bytes,
  header_from, subject,
  total_cents, fee_cents, confirmation_id, payment_date, scheduled_date,
  dedupe_key, dkim_authserv, dkim_domains, dkim_verified,
  notified, notify_error, archived,
  quote_status, bill_id, sats, rate_usd, rate_source,
  btc_address, address_position, addresses_remaining
) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,
          ?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33)`;

function clip(value, max = 300) {
  if (value == null) return null;
  const s = String(value);
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * @param {object} db D1Database binding
 * @param {object} result ingest result
 * @param {object} env
 * @param {{now?: () => Date}} [deps]
 */
export async function appendEvent(db, result, env = {}, deps = {}) {
  if (!db) return { recorded: false, skipped: 'no_d1_binding' };
  const now = (deps.now ? deps.now() : new Date()).toISOString();
  const route = result.routeId ? routeById(result.routeId, routesFor(env)) : null;
  const f = result.facts;

  try {
    await db
      .prepare(INSERT)
      .bind(
        now,
        result.outcome,
        clip(result.reason),
        result.routeId ?? null,
        route?.parser_id ?? null,
        route?.name ?? null,
        clip(result.source?.envelopeFrom ?? null),
        clip(result.source?.envelopeTo ?? null),
        // JSON rather than a joined string: these are addresses, and a comma is
        // legal inside a quoted local part.
        result.source?.recipients?.length
          ? clip(JSON.stringify(result.source.recipients), 600)
          : null,
        clip(result.source?.messageId ?? null, 200),
        result.source?.sizeBytes ?? null,
        clip(result.source?.headerFrom ?? null),
        clip(result.source?.subject ?? null),
        f?.total_charged_cents ?? null,
        f?.fee_cents ?? null,
        clip(f?.confirmation_id ?? null, 200),
        f?.payment_date ?? null,
        f?.scheduled_date ?? null,
        clip(result.dedupeKey ?? null, 300),
        clip(result.dkim?.authservId ?? null, 120),
        result.dkim?.passedDomains ? JSON.stringify(result.dkim.passedDomains) : null,
        result.dkim?.verified ? 1 : 0,
        result.notification?.notified ? 1 : 0,
        clip(result.notification?.error ?? null),
        result.archived ? 1 : 0,
        result.quote?.status ?? null,
        // The bill this message was attributed to, whatever the outcome — not
        // only when a payment request came out of it.
        clip(result.billId ?? result.quote?.billId ?? null, 120),
        result.quote?.sats ?? null,
        result.quote?.rate?.usdPerBtc ?? null,
        clip(result.quote?.rate?.source ?? null, 40),
        // The address is recorded because it is the only way to reconcile a
        // payment later. It is not secret — it is about to be published to the
        // bitcoin network — but it IS linkable, which is why nothing else in
        // this row identifies the humans involved beyond a bill id.
        clip(result.quote?.address ?? null, 120),
        result.quote?.addressPosition ?? null,
        result.quote?.remaining ?? null,
      )
      .run();
    return { recorded: true };
  } catch (err) {
    // The audit log must never cost us the decision we just made.
    return { recorded: false, error: String((err && err.message) || err) };
  }
}

/** Most recent events first. */
export async function listEvents(db, { limit = 100 } = {}) {
  if (!db) return { ok: false, reason: 'no_d1_binding', rows: [] };
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
  try {
    const { results } = await db
      .prepare('SELECT * FROM ingest_events ORDER BY id DESC LIMIT ?1')
      .bind(capped)
      .all();
    return { ok: true, rows: results || [] };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err), rows: [] };
  }
}
