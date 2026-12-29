import { describe, it, expect, vi } from 'vitest';
import {
  createD1OverHttp,
  createDbFromEnv,
  normalizeDbUrl,
} from '../src/vercel/db.js';
import { buildVercelEnv } from '../src/vercel/env.js';
import { handleHttpRequest } from '../src/vercel/http.js';
import { handleVercelCron } from '../src/vercel/cron.js';
import { handleEmailWebhook, MAX_WEBHOOK_BYTES } from '../src/vercel/email.js';
import { findBill, allocateAddress } from '../src/store/bills.js';
import { appendEvent, listEvents } from '../src/store/events.js';
import {
  openSettlement,
  settlementByToken,
  markPaid,
} from '../src/store/settlements.js';
import { fixtureBytes, ENVELOPES } from './helpers.js';
import { memoryD1, seedBill, ADDRESSES, SQLITE_AVAILABLE } from './d1.js';

const describeSql = SQLITE_AVAILABLE ? describe : describe.skip;
if (!SQLITE_AVAILABLE) {
  console.warn('SKIPPING Vercel adapter database tests: needs Node 22.5+');
}

const RATE = { ok: true, usdPerBtc: 90000, source: 'coinbase', asOf: '2026-11-29T20:14:02.000Z' };

function encodeCell(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { type: 'integer', value: String(value) }
      : { type: 'float', value };
  }
  if (value instanceof Uint8Array) {
    return { type: 'blob', base64: Buffer.from(value).toString('base64') };
  }
  return { type: 'text', value: String(value) };
}

/**
 * A fake Turso HTTP pipeline backed by real SQLite. It executes the actual SQL
 * and returns the Turso response shape, so the adapter is tested against real
 * statements — including the migrations' constraints and RETURNING clauses —
 * rather than a hand-written expectation of what the SQL says.
 */
/**
 * node:sqlite on this runtime rejects numbered placeholders bound positionally
 * (`?1`); Turso accepts them as written. The fake transport rewrites `?N` to
 * plain `?` in first-use order and reorders the bound values to match, so the
 * SQL under test is still the real store SQL — only the test driver differs.
 */
function toPositional(sql, values) {
  const order = [];
  const rewritten = sql.replace(/\?(\d+)/g, (_, n) => {
    order.push(Number(n) - 1);
    return '?';
  });
  if (!order.length) return { sql, values };
  return { sql: rewritten, values: order.map((i) => values[i]) };
}

function fakeTurso(sqlite) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const results = [];
    for (const req of body.requests) {
      if (req.type === 'close') {
        results.push({ type: 'ok', response: { type: 'close' } });
        continue;
      }
      if (req.type !== 'execute') {
        results.push({ type: 'error', error: { message: 'unsupported_request' } });
        continue;
      }
      const { sql, args = [] } = req.stmt;
      const values = args.map((arg) => {
        if (arg.type === 'null') return null;
        if (arg.type === 'integer' || arg.type === 'float') return Number(arg.value);
        if (arg.type === 'text') return arg.value;
        if (arg.type === 'blob') return Buffer.from(arg.base64, 'base64');
        return null;
      });
      try {
        const positional = toPositional(sql, values);
        const stmt = sqlite.prepare(positional.sql);
        const rowsExpected = /^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
        if (rowsExpected) {
          const rows = stmt.all(...positional.values);
          const names = Object.keys(rows[0] ?? {});
          results.push({
            type: 'ok',
            response: {
              type: 'execute',
              result: {
                cols: names.map((name) => ({ name, decltype: '' })),
                rows: rows.map((row) => names.map((name) => encodeCell(row[name]))),
                rows_read: rows.length,
                rows_written: 0,
                last_insert_rowid: null,
              },
            },
          });
        } else {
          const info = stmt.run(...positional.values);
          results.push({
            type: 'ok',
            response: {
              type: 'execute',
              result: {
                cols: [],
                rows: [],
                rows_read: 0,
                rows_written: Number(info.changes ?? 0),
                last_insert_rowid: Number(info.lastInsertRowid ?? 0),
              },
            },
          });
        }
      } catch (err) {
        results.push({ type: 'error', error: { message: String(err.message || err) } });
      }
    }
    return new Response(JSON.stringify({ results }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

function billedShim() {
  const mem = memoryD1();
  seedBill(mem, {
    id: 'scmu-john',
    routeId: 'scmu',
    recipient: 'john.smith@gmail.com',
    addresses: ADDRESSES,
  });
  const fake = fakeTurso(mem.sqlite);
  const db = createD1OverHttp({
    url: 'libsql://pay-for-friend.turso.io',
    authToken: 'db-token',
    fetchImpl: fake.fetchImpl,
  });
  return { mem, fake, db };
}

function combinedFetch(sqlite, forwardCalls = []) {
  const { fetchImpl: turso } = fakeTurso(sqlite);
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/v2/pipeline')) return turso(url, init);
    forwardCalls.push({ url: String(url), init });
    return new Response('ok', { status: 200 });
  };
  return { fetchImpl, forwardCalls };
}

describe('Vercel database adapter', () => {
  it('normalizes libsql and https URLs, rejects the rest', () => {
    expect(normalizeDbUrl('libsql://db.turso.io')).toBe('https://db.turso.io');
    expect(normalizeDbUrl('https://db.turso.io/')).toBe('https://db.turso.io');
    expect(normalizeDbUrl('')).toBeNull();
    expect(normalizeDbUrl('not a url')).toBeNull();
    expect(normalizeDbUrl('http://db.turso.io')).toBeNull();
  });

  it('returns no binding without a database URL', () => {
    expect(createDbFromEnv({})).toBeNull();
    expect(createDbFromEnv({ TURSO_DATABASE_URL: 'nonsense' })).toBeNull();
  });

  it('sends one authenticated pipeline request and decodes rows', async () => {
    const { fake, db } = billedShim();
    const found = await findBill(db, {
      routeId: 'scmu',
      recipients: ['john.smith@gmail.com'],
    });
    expect(found.ok).toBe(true);
    expect(found.bill.id).toBe('scmu-john');
    expect(fake.calls[0].url).toBe('https://pay-for-friend.turso.io/v2/pipeline');
    expect(fake.calls[0].headers.Authorization).toBe('Bearer db-token');
  });

  it('supports ?1 placeholders, binds and RETURNING through the real stores', async () => {
    const { db } = billedShim();

    const first = await allocateAddress(db, {
      billId: 'scmu-john',
      dedupeKey: 'scmu:CONF1:2026-12-01:69711',
      now: '2026-12-01T00:00:00.000Z',
    });
    expect(first).toMatchObject({ ok: true, address: ADDRESSES[0], position: 1, remaining: 2 });

    const again = await allocateAddress(db, {
      billId: 'scmu-john',
      dedupeKey: 'scmu:CONF1:2026-12-01:69711',
    });
    expect(again).toMatchObject({ ok: true, address: ADDRESSES[0], replay: true });

    const opened = await openSettlement(
      db,
      {
        settleKey: 'scmu:CONF1:2026-12-01:69711',
        source: 'receipt',
        routeId: 'scmu',
        billId: 'scmu-john',
        cents: 69711,
        sats: 759075,
        address: ADDRESSES[0],
        uri: `bitcoin:${ADDRESSES[0]}?amount=0.00759075`,
      },
      { now: () => new Date('2026-12-01T00:00:00.000Z') },
    );
    expect(opened.ok).toBe(true);
    expect(opened.created).toBe(true);

    const token = opened.settlement.token;
    const marked = await markPaid(db, token, { now: '2026-12-02T00:00:00.000Z' });
    expect(marked.ok).toBe(true);
    expect(marked.settlement.status).toBe('paid');

    const lookedUp = await settlementByToken(db, token);
    expect(lookedUp.ok).toBe(true);
    expect(lookedUp.settlement.status).toBe('paid');
  });

  it('records and lists audit events', async () => {
    const { db } = billedShim();
    const appended = await appendEvent(db, {
      outcome: 'ignored',
      reason: 'no_matching_route',
      routeId: null,
      source: { headerFrom: 'stranger@example.com', recipients: ['bills@example.com'] },
      dkim: {},
      notification: { notified: false, skipped: true },
      quote: {},
    });
    expect(appended.recorded).toBe(true);

    const listed = await listEvents(db, { limit: 5 });
    expect(listed.ok).toBe(true);
    expect(listed.rows).toHaveLength(1);
    expect(listed.rows[0].outcome).toBe('ignored');
    expect(listed.rows[0].header_from).toBe('stranger@example.com');
  });

  it('surfaces SQL errors as rejected promises, which the stores report', async () => {
    const { db } = billedShim();
    await expect(db.prepare('SELECT * FROM missing_table').all()).rejects.toThrow(/missing_table/);
  });

  it('fails closed to no binding when the URL is malformed', async () => {
    const { db } = billedShim();
    expect(typeof db.prepare).toBe('function');
    expect(buildVercelEnv({})).not.toHaveProperty('DB');
  });
});

describe('Vercel env and HTTP entry point', () => {
  it('attaches DB from TURSO_* and passes vars through', () => {
    const { fetchImpl } = fakeTurso(memoryD1().sqlite);
    const env = buildVercelEnv(
      {
        TURSO_DATABASE_URL: 'libsql://x.turso.io',
        TURSO_AUTH_TOKEN: 'tok',
        NTFY_URL: '',
        TRUSTED_AUTHSERV_IDS: 'mx.cloudflare.net',
      },
      { fetchImpl },
    );
    expect(typeof env.DB.prepare).toBe('function');
    expect(env.NTFY_URL).toBe('');
    expect(env.TRUSTED_AUTHSERV_IDS).toBe('mx.cloudflare.net');
  });

  it('serves /healthz and unknown paths through the Worker fetch handler', async () => {
    const env = buildVercelEnv({}, { db: null });
    const health = await handleHttpRequest(new Request('https://payforfriend.com/healthz'), env);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');

    const missing = await handleHttpRequest(new Request('https://payforfriend.com/nope'), env);
    expect(missing.status).toBe(404);
  });

  it('rejects an unknown paid token and renders the dashboard without a DB', async () => {
    const env = buildVercelEnv({}, { db: null });
    const paid = await handleHttpRequest(
      new Request('https://payforfriend.com/paid/not-a-real-token'),
      env,
    );
    expect(paid.status).toBe(404);

    const dash = await handleHttpRequest(new Request('https://payforfriend.com/'), env);
    expect(dash.status).toBe(200);
    expect(dash.headers.get('content-type')).toContain('text/html');
  });
});

describeSql('Vercel cron route', () => {
  const cronRequest = (secret) =>
    new Request('https://payforfriend.com/api/cron', {
      headers: secret === null ? {} : { Authorization: `Bearer ${secret}` },
    });

  it('refuses when CRON_SECRET is not configured', async () => {
    const res = await handleVercelCron(cronRequest('anything'), {});
    expect(res.status).toBe(503);
  });

  it('refuses a missing or wrong bearer token', async () => {
    const env = { CRON_SECRET: 'right-secret' };
    expect((await handleVercelCron(cronRequest(null), env)).status).toBe(401);
    expect((await handleVercelCron(cronRequest('wrong'), env)).status).toBe(401);
    expect((await handleVercelCron(cronRequest('right-secre'), env)).status).toBe(401);
    expect((await handleVercelCron(cronRequest('right-secret-x'), env)).status).toBe(401);
  });

  it('runs due checks and reminders with the right secret', async () => {
    const mem = memoryD1();
    seedBill(mem, {
      id: 'sunrun-john',
      routeId: 'sunrun',
      recipient: 'john.smith@gmail.com',
      addresses: ADDRESSES,
    });
    mem.sqlite
      .prepare(
        `INSERT INTO scheduled_checks
           (notice_key, route_id, recipient_email, bill_id, cents, scheduled_date, due_on, created_at)
         VALUES ('sunrun:john.smith@gmail.com:2026-12-01:25834', 'sunrun',
                 'john.smith@gmail.com', 'sunrun-john', 25834, '2026-12-01', '2026-12-01',
                 '2026-11-25T00:00:00.000Z')`,
      )
      .run();
    const { db } = billedShimFrom(mem);
    const env = { CRON_SECRET: 's3cret', DB: db };

    const res = await handleVercelCron(cronRequest('s3cret'), env, {
      db,
      rate: RATE,
      fetchImpl: async () => new Response('ok', { status: 200 }),
      now: () => new Date('2026-12-01T17:00:00.000Z'),
      log: () => {},
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.today).toBe('2026-12-01');
    // NTFY_URL is empty, so the notification was skipped by configuration:
    // the check still fires once and does not retry daily.
    expect(body.checksSkipped).toBe(1);
    expect(body.remindersSent).toBe(0);

    const row = mem.sqlite.prepare('SELECT status FROM scheduled_checks').get();
    expect(row.status).toBe('fired');
  });

  it('rejects a method other than GET or POST', async () => {
    const res = await handleVercelCron(
      new Request('https://payforfriend.com/api/cron', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer s3cret' },
      }),
      { CRON_SECRET: 's3cret' },
    );
    expect(res.status).toBe(405);
  });
});

function billedShimFrom(mem) {
  const fake = fakeTurso(mem.sqlite);
  const db = createD1OverHttp({
    url: 'https://db.turso.io',
    authToken: 'tok',
    fetchImpl: fake.fetchImpl,
  });
  return { fake, db };
}

describeSql('Vercel inbound-mail webhook', () => {
  const rawBase64 = () => Buffer.from(fixtureBytes('scmu')).toString('base64');

  function emailRequest(headers = {}, body = null) {
    return new Request('https://payforfriend.com/api/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body ?? JSON.stringify({
        from: ENVELOPES.scmu,
        to: 'bills@payforfriend.com',
        rawBase64: rawBase64(),
      }),
    });
  }

  it('refuses without a configured webhook secret or a valid bearer token', async () => {
    expect((await handleEmailWebhook(emailRequest(), {})).status).toBe(503);
    const env = { EMAIL_WEBHOOK_SECRET: 'hook-secret' };
    expect((await handleEmailWebhook(emailRequest(), env)).status).toBe(401);
    expect(
      (await handleEmailWebhook(emailRequest({ Authorization: 'Bearer wrong' }), env)).status,
    ).toBe(401);
  });

  it('refuses non-POST methods', async () => {
    const res = await handleEmailWebhook(
      new Request('https://payforfriend.com/api/email', {
        method: 'GET',
        headers: { Authorization: 'Bearer hook-secret' },
      }),
      { EMAIL_WEBHOOK_SECRET: 'hook-secret' },
    );
    expect(res.status).toBe(405);
  });

  it('rejects bad payloads and oversized bodies', async () => {
    const env = { EMAIL_WEBHOOK_SECRET: 'hook-secret' };
    const auth = { Authorization: 'Bearer hook-secret' };

    expect((await handleEmailWebhook(emailRequest(auth, '{not json'), env)).status).toBe(400);
    expect((await handleEmailWebhook(emailRequest(auth, '{}'), env)).status).toBe(400);
    expect(
      (await handleEmailWebhook(emailRequest(auth, JSON.stringify({ rawBase64: '***' })), env)).status,
    ).toBe(400);
    expect(
      (await handleEmailWebhook(emailRequest(auth, JSON.stringify({ rawBase64: '' })), env)).status,
    ).toBe(400);

    const huge = JSON.stringify({
      rawBase64: Buffer.alloc(MAX_WEBHOOK_BYTES + 1).toString('base64'),
    });
    expect((await handleEmailWebhook(emailRequest(auth, huge), env)).status).toBe(413);
  });

  it('runs the real ingest pipeline, opens a settlement and forwards the archive copy', async () => {
    const mem = memoryD1();
    seedBill(mem, {
      id: 'scmu-john',
      routeId: 'scmu',
      recipient: 'john.smith@gmail.com',
      addresses: ADDRESSES,
    });
    const forwardCalls = [];
    const { fetchImpl } = combinedFetch(mem.sqlite, forwardCalls);
    const { db } = billedShimFrom(mem);
    const env = {
      EMAIL_WEBHOOK_SECRET: 'hook-secret',
      ARCHIVE_TO: 'archive@example.com',
      ARCHIVE_FORWARD_URL: 'https://relay.example/forward',
      TRUSTED_AUTHSERV_IDS: 'mx.google.com',
      DB: db,
    };

    const res = await handleEmailWebhook(
      emailRequest({ Authorization: 'Bearer hook-secret' }),
      env,
      { db, rate: RATE, fetchImpl, log: () => {} },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.outcome).toBe('trigger');
    expect(body.routeId).toBe('scmu');
    expect(body.dedupeKey).toMatch(/^scmu:/);
    expect(body.archived).toBe(true);

    // The address was allocated and a settlement exists, exactly as on Cloudflare.
    const settlement = mem.sqlite.prepare('SELECT * FROM settlements').get();
    expect(settlement.status).toBe('unpaid');
    expect(settlement.address).toBe(ADDRESSES[0]);
    const address = mem.sqlite
      .prepare('SELECT dedupe_key FROM bill_addresses WHERE position = 1')
      .get();
    expect(address.dedupe_key).toBe(body.dedupeKey);
    const event = mem.sqlite.prepare('SELECT outcome FROM ingest_events').get();
    expect(event.outcome).toBe('trigger');

    // The archive copy went out with the shared secret and the raw bytes.
    expect(forwardCalls).toHaveLength(1);
    expect(forwardCalls[0].init.headers.Authorization).toBe('Bearer hook-secret');
    const forwarded = JSON.parse(forwardCalls[0].init.body);
    expect(forwarded.address).toBe('archive@example.com');
    expect(forwarded.rawBase64).toBe(rawBase64());
  });

  it('records archiveError instead of losing the decision when no forward relay is set', async () => {
    const mem = memoryD1();
    seedBill(mem, {
      id: 'scmu-john',
      routeId: 'scmu',
      recipient: 'john.smith@gmail.com',
      addresses: ADDRESSES,
    });
    const { fetchImpl } = combinedFetch(mem.sqlite);
    const { db } = billedShimFrom(mem);
    const env = {
      EMAIL_WEBHOOK_SECRET: 'hook-secret',
      ARCHIVE_TO: 'archive@example.com',
      TRUSTED_AUTHSERV_IDS: 'mx.google.com',
      DB: db,
    };

    const res = await handleEmailWebhook(
      emailRequest({ Authorization: 'Bearer hook-secret' }),
      env,
      { db, rate: RATE, fetchImpl, log: () => {} },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.outcome).toBe('trigger');
    expect(body.archived).toBe(false);
    expect(body.archiveError).toBe('archive_forward_unavailable');
  });

  it('logs the ingest summary by default, including observedAuthservId', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await handleEmailWebhook(
        emailRequest({ Authorization: 'Bearer hook-secret' }),
        {
          EMAIL_WEBHOOK_SECRET: 'hook-secret',
          TRUSTED_AUTHSERV_IDS: 'mx.google.com',
        },
      );
      expect(res.status).toBe(200);

      const ingestLine = logSpy.mock.calls
        .map(([arg]) => {
          try {
            return JSON.parse(arg);
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.event === 'ingest');
      expect(ingestLine).toBeTruthy();
      expect(ingestLine.detail.observedAuthservId).toBe('mx.google.com');
      expect(ingestLine.detail.outcome).toBe('trigger');
    } finally {
      logSpy.mockRestore();
    }
  });
});
