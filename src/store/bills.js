/**
 * store/bills — D1 adapter for bills and their address lists.
 *
 * Two operations, both narrow on purpose:
 *   findBill        read-only lookup of which bill a receipt belongs to
 *   allocateAddress consume the next unused address for that bill
 *
 * There is no create, no update and no delete here. Bills and addresses are put
 * in by a human with `wrangler d1 execute` (see scripts/add-bill.mjs), so the
 * internet-facing Worker has no write path to a destination address — the one
 * column it can write is `dedupe_key`, marking an address spent.
 *
 * Never throws. A database failure comes back as `{ok: false, reason}`, the
 * notification says there is no payment request and why, and the ingest
 * decision is untouched.
 */
import { verifyAddress } from '../settle/address.js';

/** Nothing here is reachable without D1; say so once, clearly. */
const NO_DB = { ok: false, reason: 'no_d1_binding' };

/**
 * The active bill a receipt belongs to.
 *
 * Matched on (route_id, recipient_email). `recipients` is the candidate list
 * from the message — To, Cc, Delivered-To and friends — so a receipt matches
 * whichever configured bill names one of its recipients.
 *
 * Fails closed on ambiguity. The schema's partial unique index makes two active
 * bills on the same pair impossible, so this can only fire if a receipt names
 * the recipient addresses of two different bills at once (a Cc to both), where
 * there is genuinely no safe answer.
 *
 * @param {object} db D1Database
 * @param {{routeId: string|null, recipients: string[]}} input
 * @returns {Promise<{ok: true, bill: object}|{ok: false, reason: string, candidates?: string[]}>}
 */
export async function findBill(db, { routeId, recipients = [] } = {}) {
  if (!db) return NO_DB;
  if (!routeId) return { ok: false, reason: 'no_route' };
  const list = (recipients || []).map((r) => String(r || '').toLowerCase()).filter(Boolean);
  if (!list.length) return { ok: false, reason: 'no_recipient_on_message' };

  const placeholders = list.map((_, i) => `?${i + 2}`).join(',');
  try {
    const { results } = await db
      .prepare(
        `SELECT * FROM bills
          WHERE route_id = ?1 AND active = 1 AND recipient_email IN (${placeholders})`,
      )
      .bind(routeId, ...list)
      .all();
    const rows = results || [];
    if (rows.length === 0) return { ok: false, reason: 'no_bill_for_recipient', candidates: list };
    if (rows.length > 1) {
      return { ok: false, reason: 'ambiguous_bill_for_recipient', candidates: rows.map((r) => r.id) };
    }
    return { ok: true, bill: rows[0] };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/**
 * Consume the next unused address for a bill, idempotently.
 *
 * Idempotency is keyed on the receipt's dedupe_key and enforced by a unique
 * index, so a re-delivered receipt yields the SAME address rather than burning
 * another. That matters: a second address for one bill would present the
 * btc_payer with two destinations and no way to know which is live.
 *
 * `remaining` is the count still unused AFTER this allocation, and
 * `isLast: true` means the list is now empty and the proxy_payer has to supply
 * more addresses before the next bill arrives.
 *
 * @param {object} db D1Database
 * @param {{billId: string, dedupeKey: string, now?: string}} input
 * @returns {Promise<{ok: true, address: string, position: number, remaining: number,
 *                    isLast: boolean, replay: boolean}
 *                 | {ok: false, reason: string, remaining?: number}>}
 */
export async function allocateAddress(db, { billId, dedupeKey, now = null } = {}) {
  if (!db) return NO_DB;
  if (!billId) return { ok: false, reason: 'no_bill' };
  // Without a dedupe key there is no idempotency, so there is no allocation:
  // every re-delivery would eat another address.
  if (!dedupeKey) return { ok: false, reason: 'no_dedupe_key' };

  const stamp = now || new Date().toISOString();
  const countUnused = async () => {
    const row = await db
      .prepare('SELECT COUNT(*) AS n FROM bill_addresses WHERE bill_id = ?1 AND dedupe_key IS NULL')
      .bind(billId)
      .first();
    return Number(row?.n ?? 0);
  };

  try {
    // Replay first. A receipt that has already been allocated an address must
    // always see that same address.
    const prior = await db
      .prepare('SELECT address, position FROM bill_addresses WHERE bill_id = ?1 AND dedupe_key = ?2')
      .bind(billId, dedupeKey)
      .first();
    if (prior) {
      const remaining = await countUnused();
      return {
        ok: true,
        address: prior.address,
        position: Number(prior.position),
        remaining,
        isLast: remaining === 0,
        replay: true,
      };
    }

    // Claim the lowest unused position. Single statement, so two concurrent
    // invocations cannot both claim the same row; the loser's UPDATE affects
    // nothing and it retries the replay read above on its next pass.
    const claimed = await db
      .prepare(
        `UPDATE bill_addresses
            SET dedupe_key = ?2, allocated_at = ?3
          WHERE id = (
            SELECT id FROM bill_addresses
             WHERE bill_id = ?1 AND dedupe_key IS NULL
             ORDER BY position LIMIT 1
          )
        RETURNING address, position`,
      )
      .bind(billId, dedupeKey, stamp)
      .first();

    if (!claimed) return { ok: false, reason: 'address_list_exhausted', remaining: 0 };

    // Verified again on the way out. The insert script checks the checksum, but
    // this is the last gate before a real address reaches a real wallet, and it
    // costs nothing.
    if (!verifyAddress(claimed.address).ok) {
      return { ok: false, reason: 'invalid_address_in_db', address: claimed.address };
    }

    const remaining = await countUnused();
    return {
      ok: true,
      address: claimed.address,
      position: Number(claimed.position),
      remaining,
      isLast: remaining === 0,
      replay: false,
    };
  } catch (err) {
    return { ok: false, reason: `d1_error:${String((err && err.message) || err)}` };
  }
}

/** Read-only summary for the dashboard: how many addresses each bill has left. */
export async function listBills(db) {
  if (!db) return { ok: false, reason: 'no_d1_binding', rows: [] };
  try {
    const { results } = await db
      .prepare(
        // ln_address is selected because the dashboard decides a bill's whole
        // presentation from it: a Lightning bill has one reusable address, so
        // it has no list to run out of and must not be warned about one.
        //
        // The `a.id IS NOT NULL` guard matters. A LEFT JOIN against a bill with
        // no addresses still yields one row of NULLs, and `a.dedupe_key IS
        // NULL` is TRUE for it — so without the guard a bill with ZERO
        // addresses reports `remaining = 1`, which reads as "one left" and
        // suppresses the out-of-addresses warning entirely.
        `SELECT b.id, b.route_id, b.recipient_email, b.proxy_payer, b.btc_payer, b.active,
                b.ln_address,
                COUNT(a.id)                                      AS total,
                SUM(CASE WHEN a.id IS NOT NULL AND a.dedupe_key IS NULL THEN 1 ELSE 0 END)
                                                                 AS remaining
           FROM bills b
           LEFT JOIN bill_addresses a ON a.bill_id = b.id
          GROUP BY b.id
          ORDER BY b.id`,
      )
      .all();
    return { ok: true, rows: results || [] };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err), rows: [] };
  }
}
