import { describe, it, expect } from 'vitest';
import { findBill, allocateAddress, listBills } from '../src/store/bills.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';

// These suites run the real migration SQL, which needs node:sqlite (Node 22.5+).
const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;
if (!SQLITE_AVAILABLE) {
  console.warn('SKIPPING bills tests: node:sqlite unavailable, needs Node 22.5+');
}

function withBill(overrides = {}) {
  const db = memoryD1();
  seedBill(db, {
    id: 'sunrun-john',
    routeId: 'sunrun',
    recipient: 'john.smith@gmail.com',
    addresses: ADDRESSES,
    ...overrides,
  });
  return db;
}

describeSql('findBill', () => {
  it('matches on biller template plus recipient address', async () => {
    const db = withBill();
    const found = await findBill(db, { routeId: 'sunrun', recipients: ['john.smith@gmail.com'] });
    expect(found.ok).toBe(true);
    expect(found.bill.id).toBe('sunrun-john');
  });

  it('matches a recipient found anywhere in the candidate list', async () => {
    const db = withBill();
    const found = await findBill(db, {
      routeId: 'sunrun',
      recipients: ['bills@payforfriend.com', 'someone@else.com', 'john.smith@gmail.com'],
    });
    expect(found.ok).toBe(true);
  });

  it('is case-insensitive on the recipient', async () => {
    const db = withBill();
    const found = await findBill(db, { routeId: 'sunrun', recipients: ['John.Smith@Gmail.com'] });
    expect(found.ok).toBe(true);
  });

  it('refuses when the template matches but the recipient does not', async () => {
    // Two people can have a Sunrun account. A receipt for the wrong one must
    // not settle against this bill's addresses.
    const db = withBill();
    const found = await findBill(db, { routeId: 'sunrun', recipients: ['someone@else.com'] });
    expect(found).toMatchObject({ ok: false, reason: 'no_bill_for_recipient' });
  });

  it('refuses when the recipient matches but the template does not', async () => {
    const db = withBill();
    const found = await findBill(db, { routeId: 'pge', recipients: ['john.smith@gmail.com'] });
    expect(found).toMatchObject({ ok: false, reason: 'no_bill_for_recipient' });
  });

  it('ignores an inactive bill', async () => {
    const db = withBill({ active: 0 });
    const found = await findBill(db, { routeId: 'sunrun', recipients: ['john.smith@gmail.com'] });
    expect(found.ok).toBe(false);
  });

  it('refuses when a receipt matches two bills at once', async () => {
    // A receipt Cc-ed to both parties has no safe answer, so there is no answer.
    const db = withBill();
    seedBill(db, {
      id: 'sunrun-jane',
      routeId: 'sunrun',
      recipient: 'jane@gmail.com',
      addresses: ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'],
    });
    const found = await findBill(db, {
      routeId: 'sunrun',
      recipients: ['john.smith@gmail.com', 'jane@gmail.com'],
    });
    expect(found).toMatchObject({ ok: false, reason: 'ambiguous_bill_for_recipient' });
  });

  it('refuses without a D1 binding or a recipient, rather than throwing', async () => {
    expect(await findBill(null, { routeId: 'sunrun', recipients: ['a@b.com'] })).toMatchObject({
      ok: false,
      reason: 'no_d1_binding',
    });
    const db = withBill();
    expect(await findBill(db, { routeId: 'sunrun', recipients: [] })).toMatchObject({
      ok: false,
      reason: 'no_recipient_on_message',
    });
  });

  it('cannot be tricked by a recipient containing SQL', async () => {
    const db = withBill();
    const found = await findBill(db, {
      routeId: 'sunrun',
      recipients: ["' OR 1=1 --@evil.com"],
    });
    expect(found.ok).toBe(false);
  });
});

describeSql('allocateAddress', () => {
  const key = (n) => `sunrun:CONF${n}:2026-12-0${n}:19900`;

  it('hands out addresses in order', async () => {
    const db = withBill();
    const first = await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(1) });
    const second = await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(2) });
    expect(first).toMatchObject({ ok: true, address: ADDRESSES[0], position: 1, remaining: 2 });
    expect(second).toMatchObject({ ok: true, address: ADDRESSES[1], position: 2, remaining: 1 });
  });

  it('returns the SAME address for a re-delivered receipt', async () => {
    // Two addresses for one bill would show the btc_payer two destinations with
    // no way to tell which is live, and would burn the list twice as fast.
    const db = withBill();
    const first = await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(1) });
    const again = await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(1) });
    expect(again.address).toBe(first.address);
    expect(again.position).toBe(first.position);
    expect(again.replay).toBe(true);
    expect(again.remaining).toBe(2);
  });

  it('flags the last address, so more can be loaded before the next bill', async () => {
    const db = withBill();
    const results = [];
    for (let i = 1; i <= 3; i += 1) {
      results.push(await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(i) }));
    }
    expect(results.map((r) => r.isLast)).toEqual([false, false, true]);
    expect(results[2].remaining).toBe(0);
  });

  it('fails closed once the list is empty, never reusing an address', async () => {
    const db = withBill({ addresses: [ADDRESSES[0]] });
    await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(1) });
    const exhausted = await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(2) });
    expect(exhausted).toMatchObject({ ok: false, reason: 'address_list_exhausted', remaining: 0 });
  });

  it('refuses to allocate without a dedupe key', async () => {
    // No dedupe key means no idempotency, so every re-delivery would eat an
    // address.
    const db = withBill();
    expect(await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: null })).toMatchObject({
      ok: false,
      reason: 'no_dedupe_key',
    });
  });

  it('rejects an address in the database that fails its checksum', async () => {
    const db = withBill({ addresses: [] });
    db.sqlite
      .prepare('INSERT INTO bill_addresses (bill_id, position, address) VALUES (?, ?, ?)')
      .run('sunrun-john', 1, 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5');
    const out = await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(1) });
    expect(out).toMatchObject({ ok: false, reason: 'invalid_address_in_db' });
  });

  it('allocates per bill, not globally', async () => {
    const db = withBill();
    seedBill(db, {
      id: 'pge-john',
      routeId: 'pge',
      recipient: 'john.smith@gmail.com',
      addresses: ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'],
    });
    await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: key(1) });
    const pge = await allocateAddress(db, { billId: 'pge-john', dedupeKey: 'pge:X:2026-12-01:100' });
    expect(pge).toMatchObject({ ok: true, position: 1, isLast: true });
  });
});

describeSql('schema constraints', () => {
  it('forbids a second active bill on the same template and recipient', () => {
    const db = withBill();
    expect(() =>
      seedBill(db, {
        id: 'sunrun-john-dup',
        routeId: 'sunrun',
        recipient: 'john.smith@gmail.com',
        addresses: ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'],
      }),
    ).toThrow();
  });

  it('forbids the same address appearing twice', () => {
    const db = withBill();
    expect(() =>
      db.sqlite
        .prepare('INSERT INTO bill_addresses (bill_id, position, address) VALUES (?, ?, ?)')
        .run('sunrun-john', 99, ADDRESSES[0]),
    ).toThrow();
  });
});

describeSql('listBills', () => {
  it('reports how many addresses each bill has left', async () => {
    const db = withBill();
    await allocateAddress(db, { billId: 'sunrun-john', dedupeKey: 'sunrun:A:2026-12-01:1' });
    const { ok, rows } = await listBills(db);
    expect(ok).toBe(true);
    expect(rows[0]).toMatchObject({ id: 'sunrun-john', total: 3, remaining: 2 });
  });
});

describeSql('listBills reports what the dashboard needs', () => {
  it('reports remaining 0 for a bill with no addresses, not 1', async () => {
    // A LEFT JOIN against a bill with no addresses still yields one row of
    // NULLs, and `dedupe_key IS NULL` is TRUE for it. Without a guard that
    // counts as one remaining address — so an on-chain bill with none looks
    // stocked and is never warned about.
    const db = memoryD1();
    seedBill(db, { id: 'empty-bill', routeId: 'scmu', recipient: 'a@b.com', addresses: [] });
    const { rows } = await listBills(db);
    expect(rows[0]).toMatchObject({ id: 'empty-bill', total: 0, remaining: 0 });
  });

  it('still counts correctly once addresses exist', async () => {
    const db = memoryD1();
    seedBill(db, { id: 'scmu-john', routeId: 'scmu', recipient: 'a@b.com', addresses: ADDRESSES });
    await allocateAddress(db, { billId: 'scmu-john', dedupeKey: 'k1' });
    const { rows } = await listBills(db);
    expect(rows[0]).toMatchObject({ total: 3, remaining: 2 });
  });

  it('exposes ln_address, which decides the whole presentation', async () => {
    // Omitting it made every Lightning bill look like an on-chain one with an
    // empty list, so the dashboard warned about running out of addresses.
    const db = memoryD1();
    db.sqlite
      .prepare(
        `INSERT INTO bills (id, route_id, recipient_email, proxy_payer, btc_payer, active, ln_address, created_at)
         VALUES ('scmu-peter','scmu','peter@example.com','Peter','V',1,'aglowcap285@walletofsatoshi.com','2026-12-12T00:00:00Z')`,
      )
      .run();
    const { rows } = await listBills(db);
    expect(rows[0].ln_address).toBe('aglowcap285@walletofsatoshi.com');
    expect(rows[0].remaining).toBe(0);
  });
});
