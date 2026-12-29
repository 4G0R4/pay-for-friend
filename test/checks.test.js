import { describe, it, expect } from 'vitest';
import {
  scheduleCheck,
  dueChecks,
  markChecked,
  listChecks,
  dueOnFor,
  noticeKeyFor,
} from '../src/store/checks.js';
import { memoryD1, SQLITE_AVAILABLE } from './d1.js';

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;

const NOTICE = {
  routeId: 'sunrun',
  recipientEmail: 'john.smith@gmail.com',
  billId: 'sunrun-john',
  cents: 25834,
  scheduledDate: '2026-12-01',
};

describe('dueOnFor', () => {
  it('asks on the stated date itself', () => {
    // Changed deliberately from scheduled_date + 1. The request now repeats
    // daily until marked paid, so asking on the day costs nothing when the ACH
    // has not posted yet, and settles a day sooner when it has.
    expect(dueOnFor('2026-12-01')).toBe('2026-12-01');
    expect(dueOnFor('2026-12-31')).toBe('2026-12-31');
    expect(dueOnFor('2028-02-29')).toBe('2028-02-29');
  });

  it('refuses anything that is not an ISO date', () => {
    for (const bad of ['12/1/2026', '2026-12', '', null, undefined, 'tomorrow']) {
      expect(dueOnFor(bad)).toBeNull();
    }
  });
});

describe('noticeKeyFor', () => {
  it('is composite, like the settlement dedupe key', () => {
    // An advance notice has no confirmation id, so the only identity available
    // is bill + date + amount.
    expect(noticeKeyFor(NOTICE)).toBe('sunrun:john.smith@gmail.com:2026-12-01:25834');
  });

  it('distinguishes months, amounts and recipients', () => {
    const base = noticeKeyFor(NOTICE);
    expect(noticeKeyFor({ ...NOTICE, scheduledDate: '2027-01-01' })).not.toBe(base);
    expect(noticeKeyFor({ ...NOTICE, cents: 25835 })).not.toBe(base);
    expect(noticeKeyFor({ ...NOTICE, recipientEmail: 'jane@gmail.com' })).not.toBe(base);
  });

  it('refuses an incomplete notice rather than inventing a key', () => {
    expect(noticeKeyFor({ ...NOTICE, scheduledDate: null })).toBeNull();
    expect(noticeKeyFor({ ...NOTICE, cents: null })).toBeNull();
    expect(noticeKeyFor({ ...NOTICE, routeId: null })).toBeNull();
  });
});

describeSql('scheduleCheck', () => {
  it('books a check for the day after the stated date', async () => {
    const db = memoryD1();
    const out = await scheduleCheck(db, NOTICE);
    expect(out).toMatchObject({ ok: true, scheduled: true, dueOn: '2026-12-01' });
  });

  it('is idempotent: a re-delivered notice books nothing new', async () => {
    // Two checks would mean two payment requests for one charge.
    const db = memoryD1();
    await scheduleCheck(db, NOTICE);
    const again = await scheduleCheck(db, NOTICE);
    expect(again).toMatchObject({ ok: true, scheduled: false, duplicate: true, dueOn: '2026-12-01' });
    const { rows } = await listChecks(db);
    expect(rows).toHaveLength(1);
  });

  it('books next month separately', async () => {
    const db = memoryD1();
    await scheduleCheck(db, NOTICE);
    await scheduleCheck(db, { ...NOTICE, scheduledDate: '2027-01-01' });
    const { rows } = await listChecks(db);
    expect(rows).toHaveLength(2);
  });

  it('refuses a notice with no date or no amount', async () => {
    const db = memoryD1();
    expect(await scheduleCheck(db, { ...NOTICE, scheduledDate: null })).toMatchObject({
      ok: false,
      reason: 'incomplete_notice',
    });
    expect(await scheduleCheck(db, { ...NOTICE, cents: null })).toMatchObject({ ok: false });
  });

  it('reports a missing binding rather than throwing', async () => {
    expect(await scheduleCheck(null, NOTICE)).toMatchObject({ ok: false, reason: 'no_d1_binding' });
  });
});

describeSql('dueChecks', () => {
  async function seeded() {
    const db = memoryD1();
    await scheduleCheck(db, NOTICE); // due 2026-12-01
    await scheduleCheck(db, { ...NOTICE, scheduledDate: '2027-01-01' }); // due 2027-01-01
    return db;
  }

  it('returns nothing before the stated date', async () => {
    const db = await seeded();
    expect((await dueChecks(db, '2026-11-30')).rows).toHaveLength(0);
  });

  it('returns a check on its due day', async () => {
    const db = await seeded();
    const { rows } = await dueChecks(db, '2026-12-02');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cents: 25834, scheduled_date: '2026-12-01', status: 'pending' });
  });

  it('catches up on overdue checks after a missed cron run', async () => {
    const db = await seeded();
    expect((await dueChecks(db, '2027-01-05')).rows).toHaveLength(2);
  });

  it('ignores checks that already fired', async () => {
    const db = await seeded();
    const [first] = (await dueChecks(db, '2026-12-01')).rows;
    await markChecked(db, first.id, { fired: true });
    expect((await dueChecks(db, '2026-12-01')).rows).toHaveLength(0);
  });

  it('refuses a malformed today rather than returning everything', async () => {
    const db = await seeded();
    expect(await dueChecks(db, 'now')).toMatchObject({ ok: false, reason: 'bad_today' });
  });
});

describeSql('markChecked', () => {
  async function onePending() {
    const db = memoryD1();
    await scheduleCheck(db, NOTICE);
    const [row] = (await dueChecks(db, '2026-12-01')).rows;
    return { db, id: row.id };
  }

  it('records a failure and leaves the check pending, so tomorrow retries', async () => {
    const { db, id } = await onePending();
    const out = await markChecked(db, id, { fired: false, error: 'no_rate' });
    expect(out).toMatchObject({ ok: true, status: 'pending', attempts: 1 });
    expect((await dueChecks(db, '2026-12-01')).rows).toHaveLength(1);
  });

  it('abandons a check that keeps failing, so it stops nagging for ever', async () => {
    const { db, id } = await onePending();
    let status;
    for (let i = 0; i < 10; i += 1) {
      ({ status } = await markChecked(db, id, { fired: false, error: 'no_bill', maxAttempts: 10 }));
    }
    expect(status).toBe('abandoned');
    expect((await dueChecks(db, '2027-06-01')).rows).toHaveLength(0);
    // Still visible, so an abandoned check is not a silent loss.
    const { rows } = await listChecks(db);
    expect(rows[0]).toMatchObject({ status: 'abandoned', attempts: 10, last_error: 'no_bill' });
  });

  it('clears the error when it finally fires', async () => {
    const { db, id } = await onePending();
    await markChecked(db, id, { fired: false, error: 'no_rate' });
    await markChecked(db, id, { fired: true });
    const { rows } = await listChecks(db);
    expect(rows[0]).toMatchObject({ status: 'fired', last_error: null });
    expect(rows[0].fired_at).toBeTruthy();
  });
});
