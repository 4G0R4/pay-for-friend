/**
 * Vercel inbound-mail webhook.
 *
 * Vercel has no inbound email handler. A relay (the Cloudflare Email Routing
 * relay described in docs/deployment-vercel.md, or an inbound-mail provider)
 * POSTs the raw MIME bytes here with the SMTP envelope, authenticated by
 * EMAIL_WEBHOOK_SECRET.
 *
 * The message is handled by the SAME `handleIncomingEmail` as the Worker, with
 * a small message double carrying `from`, `to`, `raw`, `rawSize` and
 * `forward(addr)`. All classification, DKIM verdict, dedupe, settlement and
 * notification logic stays in one place.
 *
 * Size fail-closed: Vercel rejects request bodies above about 4.5 MB before
 * this code runs, so a message larger than MAX_WEBHOOK_BYTES is refused with
 * 413. Truncating it would change the bytes and break DKIM, so a refusal is the
 * only honest answer.
 *
 * `forward` posts to ARCHIVE_FORWARD_URL with the same shared secret. If that
 * is not configured the handler records an archiveError and keeps the
 * classification decision — the same failure mode as on Cloudflare.
 */
import { handleIncomingEmail } from '../ingest/handler.js';
import { appendEvent } from '../store/events.js';
import { bearerMatches } from './secret.js';

/** Safely under Vercel's request-body cap (about 4.5 MB). */
export const MAX_WEBHOOK_BYTES = 4 * 1024 * 1024;

function json(value, status = 200) {
  return new Response(`${JSON.stringify(value)}\n`, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function handleEmailWebhook(request, env = {}, deps = {}) {
  const secret = String(env.EMAIL_WEBHOOK_SECRET ?? '').trim();
  if (!secret) return json({ error: 'webhook_not_configured' }, 503);
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
  }
  if (!bearerMatches(request, secret)) return json({ error: 'unauthorized' }, 401);

  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BYTES) {
    return json({ error: 'raw_too_large' }, 413);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  if (!payload || typeof payload !== 'object') return json({ error: 'invalid_payload' }, 400);
  if (typeof payload.rawBase64 !== 'string') return json({ error: 'missing_raw' }, 400);

  let raw;
  try {
    raw = base64ToBytes(payload.rawBase64);
  } catch {
    return json({ error: 'invalid_base64' }, 400);
  }
  if (raw.byteLength === 0) return json({ error: 'empty_raw' }, 400);
  if (raw.byteLength > MAX_WEBHOOK_BYTES) return json({ error: 'raw_too_large' }, 413);

  const from = typeof payload.from === 'string' && payload.from ? payload.from : null;
  const to = typeof payload.to === 'string' && payload.to ? payload.to : null;
  const fetchImpl = deps.fetchImpl || fetch;

  const message = {
    from,
    to,
    raw,
    rawSize: raw.byteLength,
    async forward(address) {
      const url = String(env.ARCHIVE_FORWARD_URL ?? '').trim();
      if (!url) throw new Error('archive_forward_unavailable');
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({ from, to, address, rawBase64: bytesToBase64(raw) }),
      });
      if (!res || res.ok !== true) {
        throw new Error(`archive_forward_http_${res?.status ?? 'error'}`);
      }
    },
  };

  const result = await handleIncomingEmail(message, env, {
    ...deps,
    // Same JSON log line as the Cloudflare email() handler, so
    // observedAuthservId and the rest of the ingest summary appear in Vercel's
    // function logs even when no logger is injected.
    log: deps.log || ((event, detail) => console.log(JSON.stringify({ event, detail }))),
    events: deps.events || { append: (r) => appendEvent(env.DB ?? null, r, env) },
  });

  return json({
    outcome: result.outcome,
    reason: result.reason ?? null,
    routeId: result.routeId ?? null,
    dedupeKey: result.dedupeKey ?? null,
    archived: result.archived === true,
    archiveError: result.archiveError ?? null,
  });
}
