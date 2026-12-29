/**
 * web/paid — the mark-as-paid page.
 *
 * This is the first write surface in the Worker. What it can do is deliberately
 * tiny: flip one settlement's paid state and attach a transaction id. It cannot
 * move money, cannot read another settlement, and cannot reach the dashboard.
 *
 * ## Authentication
 *
 * The token in the URL is 32 bytes from a CSPRNG and is the Worker's own
 * authentication: this route skips the REQUIRE_ACCESS check so that whether
 * Cloudflare Access also fronts it is a deployment decision, not a code one.
 *
 * An Access application covers its whole hostname by default, so in practice
 * this path is usually protected too and the token is a second factor. Where it
 * is bypassed for the sake of one-tap confirmation from a phone, the token is
 * the only factor — and then anyone holding the link can mark the settlement
 * paid. The link travels in an ntfy notification, and on ntfy.sh the topic name
 * IS the password, so "anyone who knows your topic" is the real audience. They
 * could suppress a reminder. They cannot take anything, see any other
 * settlement, or cause a payment.
 *
 * ## Why a GET mutates, which is normally wrong
 *
 * The requirement is that opening the link marks it paid immediately, with no
 * second confirmation. That makes the GET side-effecting, so a link prefetcher
 * or a mail/chat scanner can trip it. Mitigated rather than prevented: the page
 * always offers **Undo**, and the dashboard shows what is paid, so an
 * accidental mark is visible and reversible. Nothing irreversible happens here.
 */
import {
  settlementByToken,
  markPaid,
  markUnpaid,
  cancelSettlement,
  attachTxid,
  isTokenShaped,
} from '../store/settlements.js';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function money(cents) {
  if (cents == null) return '—';
  const abs = Math.abs(cents);
  return `$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function sats(value) {
  if (value == null) return '—';
  return `${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} sats`;
}

function btc(value) {
  if (value == null) return '—';
  const whole = Math.floor(value / 100_000_000);
  const frac = String(value % 100_000_000).padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

const STATUS = {
  paid: { label: 'Paid', color: '#1a7f37', bg: '#dafbe1' },
  unpaid: { label: 'Not paid', color: '#9a6700', bg: '#fff8c5' },
  cancelled: { label: 'Cancelled', color: '#59636e', bg: '#eff2f5' },
  expired: { label: 'Expired', color: '#cf222e', bg: '#ffebe9' },
};

const STYLE = `
  :root { color-scheme: light dark; --fg:#1f2328; --bg:#fff; --dim:#59636e; --line:#d1d9e0; --accent:#0969da; --card:#f6f8fa; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#e6edf3; --bg:#0d1117; --dim:#9198a1; --line:#3d444d; --accent:#4493f8; --card:#161b22; }
  }
  * { box-sizing: border-box; }
  body { margin:0; padding:24px 16px; background:var(--bg); color:var(--fg);
         font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif; }
  .wrap { max-width:520px; margin:0 auto; }
  h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:var(--dim); font-size:14px; margin:0 0 20px; }
  .badge { display:inline-block; padding:3px 12px; border-radius:999px; font-size:14px; font-weight:600; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; margin:16px 0; }
  dl { display:grid; grid-template-columns:auto 1fr; gap:6px 14px; margin:0; font-size:14px; }
  dt { color:var(--dim); }
  dd { margin:0; font-variant-numeric:tabular-nums; }
  .addr { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; word-break:break-all; }
  form { margin:16px 0 0; }
  label { display:block; font-size:14px; color:var(--dim); margin-bottom:6px; }
  input[type=text] { width:100%; padding:11px 12px; font:14px ui-monospace,SFMono-Regular,Menlo,monospace;
    border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--fg); }
  button { margin-top:10px; padding:11px 16px; font-size:15px; font-weight:600; border-radius:8px;
    border:1px solid var(--line); background:var(--bg); color:var(--fg); cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  .row { display:flex; gap:8px; flex-wrap:wrap; }
  .note { font-size:13px; color:var(--dim); margin-top:14px; }
  .err { color:#cf222e; font-size:14px; margin:10px 0; }
  .ok { color:#1a7f37; font-size:14px; margin:10px 0; }
`;

function page({ title, body }) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head><body><div class="wrap">${body}</div></body></html>`;
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // The URL carries a capability, so it must not be cached by a shared
      // cache or handed to another site as a referrer.
      'Cache-Control': 'no-store, private',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}

function notFound() {
  // Identical response for a malformed token and an unknown one: a different
  // message would let someone probe which tokens exist.
  return html(
    page({
      title: 'Not found',
      body: `<h1>Not found</h1>
      <p class="sub">This payment link is not valid. It may have been mistyped, or it may belong
      to a settlement that no longer exists.</p>`,
    }),
    404,
  );
}

function render(settlement, { message = null, error = null } = {}) {
  const st = STATUS[settlement.status] || STATUS.unpaid;
  const paid = settlement.status === 'paid';
  const action = `/paid/${encodeURIComponent(settlement.token)}`;

  return html(
    page({
      title: paid ? 'Marked paid' : 'Payment',
      body: `
  <h1>${paid ? 'Marked paid' : 'Payment request'}</h1>
  <p class="sub">${esc(settlement.route_id)}${
    settlement.bill_id ? ` · ${esc(settlement.bill_id)}` : ''
  }</p>

  <span class="badge" style="color:${st.color};background:${st.bg}">${esc(st.label)}</span>
  ${message ? `<p class="ok">${esc(message)}</p>` : ''}
  ${error ? `<p class="err">${esc(error)}</p>` : ''}

  <div class="card">
    <dl>
      <dt>Bill</dt><dd>${money(settlement.cents)}${
        settlement.charged_on ? ` on ${esc(settlement.charged_on)}` : ''
      }</dd>
      <dt>You send</dt><dd><strong>${btc(settlement.sats)} BTC</strong> (${sats(settlement.sats)})</dd>
      <dt>To</dt><dd class="addr">${esc(settlement.address)}${
        settlement.address_position ? ` <span style="color:var(--dim)">#${esc(settlement.address_position)}</span>` : ''
      }</dd>
      ${
        settlement.rate_usd
          ? `<dt>Rate</dt><dd>$${esc(Number(settlement.rate_usd).toFixed(2))}/BTC · ${esc(
              settlement.rate_source || '',
            )}</dd>`
          : ''
      }
      ${settlement.paid_at ? `<dt>Marked</dt><dd>${esc(settlement.paid_at.replace('T', ' ').replace(/\..*/, 'Z'))}</dd>` : ''}
      ${settlement.txid ? `<dt>Transaction</dt><dd class="addr">${esc(settlement.txid)}</dd>` : ''}
    </dl>
  </div>

  <form method="post" action="${esc(action)}">
    <input type="hidden" name="action" value="txid">
    <label for="txid">Bitcoin transaction id (optional, 64 hex characters)</label>
    <input type="text" id="txid" name="txid" inputmode="latin" autocapitalize="off"
      autocomplete="off" spellcheck="false" placeholder="${settlement.txid ? esc(settlement.txid) : 'a1b2c3…'}">
    <button type="submit" class="primary">${settlement.txid ? 'Replace' : 'Attach'} transaction id</button>
  </form>

  <form method="post" action="${esc(action)}">
    <div class="row">
      ${
        paid
          ? `<button type="submit" name="action" value="unpaid">Undo — not paid after all</button>`
          : `<button type="submit" name="action" value="paid" class="primary">Mark as paid</button>`
      }
      ${
        settlement.status === 'cancelled'
          ? ''
          : `<button type="submit" name="action" value="cancel">Stop reminding me</button>`
      }
    </div>
  </form>

  <p class="note">${
    paid
      ? 'Reminders have stopped. Opening this link again changes nothing.'
      : settlement.status === 'cancelled'
        ? 'Cancelled: no payment is claimed and no more reminders will be sent.'
        : settlement.status === 'expired'
          ? 'This settlement ran out of reminders. Mark it paid or cancel it to tidy it up.'
          : 'You will be reminded once a day until this is marked paid.'
  }</p>
  <p class="note">This page can only change whether this one settlement counts as paid.
  It holds no keys and cannot move money.</p>`,
    }),
  );
}

/**
 * Handle a request under /paid/.
 *
 * GET  marks paid immediately, then shows the page.
 * POST applies `action`: txid | paid | unpaid | cancel.
 *
 * @param {Request} request
 * @param {URL} url
 * @param {object} db D1Database
 * @returns {Promise<Response>}
 */
export async function handlePaid(request, url, db) {
  const token = url.pathname.slice('/paid/'.length);
  if (!isTokenShaped(token)) return notFound();
  if (!db) {
    return html(
      page({
        title: 'Unavailable',
        body: `<h1>Unavailable</h1><p class="sub">The settlement database is not configured,
        so this link cannot be used. Nothing has changed.</p>`,
      }),
      503,
    );
  }

  const found = await settlementByToken(db, token);
  if (!found.ok) return notFound();

  if (request.method === 'GET') {
    // The requirement: opening the link marks it paid, with no second step.
    // Already-paid is a no-op, so a reopened link is harmless.
    if (found.settlement.status === 'paid') {
      return render(found.settlement, { message: 'Already marked paid.' });
    }
    const updated = await markPaid(db, token);
    return updated.ok
      ? render(updated.settlement, { message: 'Marked paid. Reminders stopped.' })
      : render(found.settlement, { error: 'Could not update: please try again.' });
  }

  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return render(found.settlement, { error: 'Could not read the form.' });
  }
  const action = String(form.get('action') || '');

  if (action === 'txid') {
    const raw = String(form.get('txid') || '').trim();
    if (!raw) return render(found.settlement, { error: 'Enter a transaction id, or leave it off.' });
    const out = await attachTxid(db, token, raw);
    return out.ok
      ? render(out.settlement, { message: 'Transaction id saved.' })
      : render(found.settlement, {
          error:
            out.reason === 'txid_not_64_hex'
              ? 'That is not a bitcoin transaction id: it must be exactly 64 hex characters.'
              : 'Could not save the transaction id.',
        });
  }

  if (action === 'paid') {
    const out = await markPaid(db, token);
    return out.ok
      ? render(out.settlement, { message: 'Marked paid. Reminders stopped.' })
      : render(found.settlement, { error: 'Could not update: please try again.' });
  }

  if (action === 'unpaid') {
    const out = await markUnpaid(db, token);
    return out.ok
      ? render(out.settlement, { message: 'Set back to unpaid. Daily reminders resume.' })
      : render(found.settlement, { error: 'Could not update: please try again.' });
  }

  if (action === 'cancel') {
    const out = await cancelSettlement(db, token);
    return out.ok
      ? render(out.settlement, { message: 'Cancelled. No payment claimed, no more reminders.' })
      : render(found.settlement, { error: 'Could not update: please try again.' });
  }

  return render(found.settlement, { error: 'Unknown action.' });
}
