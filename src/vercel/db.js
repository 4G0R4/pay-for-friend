/**
 * Vercel database adapter — a D1-shaped facade over the Turso HTTP pipeline
 * API.
 *
 * Why a facade and not a new store: `src/store/*` already speaks a small
 * SQLite surface — `db.prepare(sql).bind(...).first()/all()/run()`, `?1`
 * placeholders, `RETURNING`, partial unique indexes — and
 * `diagnoseBinding` looks for `typeof env.DB.prepare === 'function'`. Matching
 * that shape keeps every store function, every migration and every test
 * unchanged between the Cloudflare and Vercel deployments.
 *
 * Why HTTP and not a client library: `test/invariants.test.js` requires zero
 * runtime dependencies in `src/`. Adding `@libsql/client` would mean changing
 * that invariant on purpose. `fetch` is all we need.
 *
 * Turso's URL is usually `libsql://…`; its HTTP endpoint is the same host over
 * https, so the scheme is rewritten here. Any missing or malformed config
 * returns no binding, which the stores already treat as fail-closed
 * (`no_d1_binding`) rather than as an empty database.
 */

const PIPELINE_PATH = '/v2/pipeline';

/** Turn `libsql://host` or `https://host` into a base URL, or null. */
export function normalizeDbUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  // Build a fresh https URL instead of changing `url.protocol`: the URL spec
  // forbids switching between special and non-special schemes in place.
  const match = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(value);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  if (scheme !== 'libsql' && scheme !== 'https') return null;
  let url;
  try {
    url = new URL(`https://${match[2]}`);
  } catch {
    return null;
  }
  if (!url.hostname) return null;
  // Keep any path prefix (some proxies mount the API under one).
  return url.toString().replace(/\/+$/, '');
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** D1 bound values -> Turso pipeline argument objects. */
function encodeArg(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'integer', value: value ? '1' : '0' };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { type: 'null' };
    // Turso carries 64-bit integers as strings to avoid JS precision loss.
    return Number.isInteger(value)
      ? { type: 'integer', value: String(value) }
      : { type: 'float', value: Number(value) };
  }
  if (value instanceof Uint8Array) return { type: 'blob', base64: bytesToBase64(value) };
  return { type: 'text', value: String(value) };
}

/** Turso cell -> plain JS value, matching what D1 returns. */
function decodeCell(cell) {
  if (!cell || cell.type === 'null') return null;
  switch (cell.type) {
    case 'integer':
      return Number(cell.value);
    case 'float':
      return Number(cell.value);
    case 'text':
      return cell.value;
    case 'blob':
      return base64ToBytes(cell.base64 ?? '');
    default:
      return cell.value ?? null;
  }
}

async function execute(baseUrl, authToken, fetchImpl, sql, args) {
  const body = JSON.stringify({
    requests: [
      { type: 'execute', stmt: { sql, args: args.map(encodeArg) } },
      { type: 'close' },
    ],
  });
  const headers = { 'Content-Type': 'application/json' };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;

  let res;
  try {
    res = await fetchImpl(`${baseUrl}${PIPELINE_PATH}`, { method: 'POST', headers, body });
  } catch (err) {
    throw new Error(`db_network_error:${String((err && err.message) || err)}`);
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`db_http_${res.status}:non_json_response`);
  }
  if (!res.ok) {
    throw new Error(`db_http_${res.status}:${json?.error ?? json?.message ?? 'request_failed'}`);
  }
  if (json?.error) throw new Error(`db_error:${json.error}`);

  const first = json?.results?.[0];
  if (!first) throw new Error('db_error:empty_response');
  if (first.type === 'error') {
    const message = first.error?.message || first.error || 'unknown';
    throw new Error(`db_error:${message}`);
  }

  const result = first.response?.result ?? {};
  const names = (result.cols || []).map((c) => (typeof c === 'string' ? c : c.name));
  const rows = (result.rows || []).map((row) => {
    const obj = {};
    names.forEach((name, i) => {
      obj[name] = decodeCell(row[i]);
    });
    return obj;
  });
  return {
    rows,
    meta: {
      changes: Number(result.rows_written ?? 0),
      last_row_id: result.last_insert_rowid ?? null,
      rows_read: Number(result.rows_read ?? 0),
      rows_written: Number(result.rows_written ?? 0),
    },
  };
}

/**
 * Build a D1-compatible database over Turso's HTTP API.
 *
 * Implements only the surface the stores and the dashboard use: `prepare`,
 * `bind`, `first`, `all`, `run`. That is deliberate — a wider D1 emulation
 * would be code nobody calls.
 */
export function createD1OverHttp({ url, authToken = '', fetchImpl = fetch } = {}) {
  const baseUrl = normalizeDbUrl(url);
  if (!baseUrl) throw new Error('invalid_database_url');
  const run = (sql, args) => execute(baseUrl, String(authToken || ''), fetchImpl, sql, args);

  return {
    prepare(sql) {
      const make = (args) => ({
        bind(...bound) {
          return make(bound);
        },
        async first(column) {
          const { rows } = await run(sql, args);
          const row = rows[0] ?? null;
          if (row && column !== undefined) return row[column] ?? null;
          return row;
        },
        async all() {
          const { rows, meta } = await run(sql, args);
          return { results: rows, success: true, meta };
        },
        async run() {
          const { meta } = await run(sql, args);
          return { success: true, meta };
        },
      });
      return make([]);
    },
  };
}

/** `/api/index.js` and `/api/cron.js` share this env builder. */
export function createDbFromEnv(source = {}, deps = {}) {
  const url = source.TURSO_DATABASE_URL;
  if (!url) return null;
  try {
    return createD1OverHttp({
      url,
      authToken: source.TURSO_AUTH_TOKEN || '',
      fetchImpl: deps.fetchImpl || fetch,
    });
  } catch {
    // A malformed URL is a config error, not a database: fail closed to no
    // binding so the dashboard shows it instead of half-working.
    return null;
  }
}
