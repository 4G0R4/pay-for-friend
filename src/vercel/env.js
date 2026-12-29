/**
 * Vercel environment builder.
 *
 * Vercel functions read configuration from `process.env`. The Worker reads the
 * same names from its bindings, so the only Vercel-specific work is attaching
 * the database facade as `DB`. Everything else is passed through unchanged.
 *
 * If no database is configured there is no `DB` key at all — the same state as
 * a Cloudflare Worker with no D1 binding, which every store already treats as
 * fail-closed.
 */
import { createDbFromEnv } from './db.js';

export function buildVercelEnv(source = {}, deps = {}) {
  const env = {};
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') continue;
    env[key] = value;
  }

  const db = deps.db !== undefined ? deps.db : createDbFromEnv(source, deps);
  if (db) env.DB = db;
  else delete env.DB;

  return env;
}
