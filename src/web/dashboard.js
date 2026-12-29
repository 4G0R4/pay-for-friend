/**
 * web/dashboard — server-rendered status page.
 *
 * Read-only by design: it shows what arrived and what was decided. It exposes no
 * action, so even a fully authenticated session cannot cause a payment.
 *
 * It does show each settlement's destination address and sats amount, because
 * that is what you need to reconcile a payment later. It never shows an unused
 * address, nor a settlement's capability token: the first is only interesting
 * to someone deciding where money should go next, and the second would let a
 * reader mark a payment paid.
 *
 * Layout is one page, organised around the BILL. Each bill carries its own
 * scheduled fiat payments and the btc settlements they produced, because those
 * are successive stages of one bill instance — separate global tables hid that
 * relationship entirely. Then the email log, then settings.
 */

const OUTCOME_STYLE = {
  trigger: { label: 'trigger', color: '#1a7f37', bg: '#dafbe1' },
  held: { label: 'held', color: '#9a6700', bg: '#fff8c5' },
  needs_attention: { label: 'needs attention', color: '#cf222e', bg: '#ffebe9' },
  expectation: { label: 'scheduled', color: '#0969da', bg: '#ddf4ff' },
  action_required: { label: 'confirm', color: '#8250df', bg: '#fbefff' },
  ignored: { label: 'ignored', color: '#59636e', bg: '#eff2f5' },
  error: { label: 'worker error', color: '#fff', bg: '#cf222e' },
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function money(cents) {
  if (cents == null) return '—';
  const neg = cents < 0;
  const abs = Math.abs(cents);
  return `${neg ? '-' : ''}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function when(iso) {
  if (!iso) return '—';
  return esc(String(iso).replace('T', ' ').replace(/\.\d+Z$/, 'Z'));
}

function badge(outcome) {
  const s = OUTCOME_STYLE[outcome] || OUTCOME_STYLE.ignored;
  return `<span class="badge" style="color:${s.color};background:${s.bg}">${esc(s.label)}</span>`;
}

function matchedCell(row) {
  if (!row.route_id) return '<span class="dim">no match</span>';
  const provider = esc(row.provider || row.route_id);
  const parser = esc(row.parser_id || row.route_id);
  return `${provider}<br><span class="dim">parser: ${parser}</span>`;
}

/** 759075 -> "759,075 sats" */
function sats(value) {
  if (value == null) return null;
  return `${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} sats`;
}

/**
 * Outcomes for which a missing bill is worth pointing out.
 *
 * `action_required` is excluded: it comes only from a verification route, which
 * is not about money and has no bill by design. `ignored` and `error` never
 * matched a biller at all.
 */
const BILLABLE_OUTCOMES = new Set(['trigger', 'held', 'expectation', 'needs_attention']);

/**
 * What the message actually caused.
 *
 * The outcome column says what the message WAS; this says what came of it, in
 * the vocabulary of the thing being built: a payment request went out, or a
 * fiat charge was scheduled for a date, or nothing did and here is why. Plus
 * the configured bill it was attributed to, which is the first question asked
 * of any row that did not settle.
 *
 * The address, rate and remaining-address count used to live here. They belong
 * to the bill's own `btc settlements` table, where the whole history of a
 * destination sits together, rather than repeated per email.
 */
function resultCell(row) {
  const lines = [];

  if (row.quote_status === 'ok') {
    lines.push('<span class="yes">payment requested</span>');
    if (row.sats != null) lines.push(`<span class="dim">${esc(sats(row.sats))}</span>`);
  } else if (row.outcome === 'expectation') {
    // An advance notice settles later, by cron, on the date the biller stated.
    lines.push('fiat payment scheduled');
    if (row.scheduled_date) lines.push(`<span class="dim">for ${esc(row.scheduled_date)}</span>`);
  } else if (row.outcome === 'action_required') {
    lines.push('confirmation link sent');
  } else if (row.quote_status && row.quote_status !== 'not_a_trigger') {
    // A trigger that earned a request but could not have one. The reason is the
    // useful part, and it is not shown anywhere else on the page.
    lines.push('<span class="no">no payment request</span>');
    lines.push(`<span class="dim">${esc(row.quote_status)}</span>`);
  } else if (row.outcome === 'held') {
    lines.push('<span class="dim">nothing — held</span>');
  } else {
    lines.push('<span class="dim">—</span>');
  }

  if (row.bill_id) {
    lines.push(`<span class="dim">bill <code>${esc(row.bill_id)}</code></span>`);
  } else if (BILLABLE_OUTCOMES.has(row.outcome)) {
    // Matched a biller but no bill: nothing can settle until one is configured,
    // and that is invisible otherwise.
    lines.push('<span class="no">no bill configured</span>');
  }

  return lines.join('<br>');
}

/**
 * Whether the notification went out.
 *
 * A refusal shows its reason inline rather than only on hover: a silent "no"
 * is what made a real delivery failure look like a configuration choice, and
 * cost days of notifications before anyone noticed.
 */
/**
 * What became of the notification for one message.
 *
 * `not sent` means NOTHING WAS MEANT TO BE SENT — the only case left now that
 * every delivered message notifies, which is an empty `NTFY_URL`. With a
 * notifier configured, a row that was not sent and carries no reason is a
 * FAILURE whose reason predates `publish()` recording one, and it says so
 * rather than reading like a deliberate choice.
 */
function notifiedCell(row, notifyConfigured = true) {
  if (row.notify_error) {
    const reason = String(row.notify_error);
    return `<span class="no" title="${esc(reason)}">failed</span><br><span class="dim">${esc(
      reason.length > 28 ? `${reason.slice(0, 28)}…` : reason,
    )}</span>`;
  }
  if (row.notified) return '<span class="yes">sent</span>';
  if (!notifyConfigured) return '<span class="dim">not sent</span>';
  return '<span class="no">failed</span><br><span class="dim">reason not recorded</span>';
}

/**
 * Sender, subject, and where it was delivered.
 *
 * The delivery line is what makes an unmatched message diagnosable: bills are
 * keyed on (route, recipient_email), so "no bill matched" is unanswerable
 * without seeing which address the biller actually wrote to. The envelope
 * sender is shown when it differs from the From header — a mismatch is normal
 * for ESP mail, and is also what a forwarded or spoofed message looks like.
 */
function senderCell(r) {
  // esc() the address, not the fallback markup — passing markup through esc()
  // renders the tags as literal text.
  const parts = [
    r.header_from ? esc(r.header_from) : '<span class="dim">no From header</span>',
  ];
  if (r.subject) parts.push(`<span class="dim">${esc(r.subject)}</span>`);
  const delivered = r.envelope_to || firstRecipient(r);
  if (delivered) parts.push(`<span class="dim">to ${esc(delivered)}</span>`);
  if (r.envelope_from && r.envelope_from !== r.header_from) {
    parts.push(`<span class="dim">envelope ${esc(r.envelope_from)}</span>`);
  }
  return parts.join('<br>');
}

function firstRecipient(r) {
  if (!r.recipients) return null;
  try {
    const list = JSON.parse(r.recipients);
    return Array.isArray(list) && list.length ? list[0] : null;
  } catch {
    return null;
  }
}

function row(r, notifyConfigured = true) {
  return `<tr>
  <td class="nowrap">${when(r.received_at)}${
    r.message_id ? `<br><span class="dim" title="Message-ID: ${esc(r.message_id)}">id</span>` : ''
  }</td>
  <td>${badge(r.outcome)}${r.reason ? `<br><span class="dim">${esc(r.reason)}</span>` : ''}</td>
  <td>${matchedCell(r)}</td>
  <td class="num">${money(r.total_cents)}${
    r.fee_cents ? `<br><span class="dim">fee ${money(r.fee_cents)}</span>` : ''
  }</td>
  <td>${senderCell(r)}</td>
  <td>${resultCell(r)}</td>
  <td>${notifiedCell(r, notifyConfigured)}</td>
</tr>`;
}

const SETTLEMENT_STYLE = {
  unpaid: { label: 'unpaid', color: '#9a6700', bg: '#fff8c5' },
  paid: { label: 'paid', color: '#1a7f37', bg: '#dafbe1' },
  cancelled: { label: 'cancelled', color: '#59636e', bg: '#eff2f5' },
  expired: { label: 'expired', color: '#cf222e', bg: '#ffebe9' },
};

const CHECK_STYLE = {
  pending: { label: 'waiting', color: '#0969da', bg: '#ddf4ff' },
  fired: { label: 'requested', color: '#1a7f37', bg: '#dafbe1' },
  abandoned: { label: 'abandoned', color: '#cf222e', bg: '#ffebe9' },
};

/**
 * The state to show for a scheduled fiat payment.
 *
 * A check's own `status` only records whether the request went out; whether the
 * money then arrived lives on the settlement it produced, linked by
 * `settle_key = check:<id>`. Showing `requested` for ever once a settlement is
 * paid would leave the first stage looking unfinished, so a settlement that has
 * left `unpaid` supplies the label.
 *
 * Derived rather than written back: one fact, one place. Copying paid state
 * into both tables would let them disagree.
 */
function stageState(check, settlements) {
  const linked = settlements.find((x) => x.settle_key === `check:${check.id}`);
  if (linked && linked.status !== 'unpaid') {
    return SETTLEMENT_STYLE[linked.status] || CHECK_STYLE[check.status] || CHECK_STYLE.pending;
  }
  return CHECK_STYLE[check.status] || CHECK_STYLE.pending;
}

function pill(style) {
  return `<span class="badge" style="color:${style.color};background:${style.bg}">${esc(
    style.label,
  )}</span>`;
}

/**
 * One bill's scheduled fiat payments.
 *
 * These are the FIRST stage: the biller said it would charge the proxy_payer on
 * a date, and nothing has been asked of the btc_payer yet. `expected date` is
 * the date the biller stated, which is also the day the request goes out.
 */
function fiatPayments(checks, settlements = []) {
  if (!checks.length) return '';
  const row = (c) => {
    const st = stageState(c, settlements);
    // due_on normally equals the stated date. It only differs on rows booked
    // before that became the rule, so say so rather than hiding it.
    const asked =
      c.due_on && c.due_on !== c.scheduled_date
        ? `<br><span class="dim">asked ${esc(c.due_on)}</span>`
        : '';
    return `<tr>
    <td>${pill(st)}${
      c.attempts > 1 ? `<br><span class="dim">${esc(c.attempts)} attempts</span>` : ''
    }</td>
    <td class="num">${money(c.cents)}</td>
    <td class="nowrap">${esc(c.scheduled_date)}${asked}</td>
    <td>${
      c.last_error ? `<span class="no">${esc(c.last_error)}</span>` : '<span class="dim">—</span>'
    }</td>
  </tr>`;
  };
  return `<h3 class="stage">scheduled fiat payments</h3>
  <div class="scroll"><table class="inner">
    <thead><tr>
      <th>State</th><th class="num">Amount</th><th>Expected date</th><th>Last error</th>
    </tr></thead><tbody>${checks.map(row).join('')}</tbody></table></div>`;
}

/**
 * One bill's bitcoin settlements.
 *
 * The SECOND stage: a payment request actually presented to the btc_payer, and
 * whether they marked it paid. Shows no token and no payment URI — a token is a
 * live capability, and this page has a wider audience than the notification
 * that carried it.
 */
function btcSettlements(settlements) {
  if (!settlements.length) return '';
  const row = (x) => {
    const st = SETTLEMENT_STYLE[x.status] || SETTLEMENT_STYLE.unpaid;
    const addr = String(x.address || '');
    return `<tr>
    <td>${pill(st)}${
      x.status === 'unpaid' && x.reminders
        ? `<br><span class="dim">${esc(x.reminders)} reminder${x.reminders === 1 ? '' : 's'}</span>`
        : ''
    }</td>
    <td class="nowrap">${when(x.created_at)}<br><span class="dim">${esc(
      x.source === 'scheduled_check' ? 'from schedule' : 'from receipt',
    )}</span></td>
    <td class="num">${money(x.cents)}<br><span class="dim">${esc(sats(x.sats))}</span></td>
    <td><span class="dim" title="${esc(addr)}"><code>${esc(
      x.rail === 'lightning' || addr.length <= 20
        ? addr
        : `${addr.slice(0, 10)}…${addr.slice(-6)}`,
    )}</code>${
      x.rail === 'lightning' ? ' <span class="dim">LN</span>' : ''
    }${x.address_position ? ` #${esc(x.address_position)}` : ''}</span></td>
    <td>${
      x.txid
        ? `<span class="yes" title="${esc(x.txid)}"><code>${esc(x.txid.slice(0, 10))}…</code></span>`
        : '<span class="dim">—</span>'
    }</td>
  </tr>`;
  };
  return `<h3 class="stage">btc settlements</h3>
  <div class="scroll"><table class="inner">
    <thead><tr>
      <th>State</th><th>Requested</th><th class="num">Amount</th><th>Address</th><th>Tx id</th>
    </tr></thead><tbody>${settlements.map(row).join('')}</tbody></table></div>`;
}

/** The header line for one bill: who, which template, and address runway. */
function billHeader(b) {
  const remaining = Number(b.remaining || 0);
  // A Lightning bill has no address list: one reusable Lightning Address, so
  // nothing to run out of and no runway to report.
  const runway = b.ln_address
    ? `<span class="dim">Lightning &middot; <code>${esc(b.ln_address)}</code></span>`
    : remaining === 0
      ? '<span class="no">no addresses left</span>'
      : `<span class="${remaining <= 2 ? 'no' : 'yes'}">${esc(remaining)}</span>
         <span class="dim">of ${esc(b.total)} addresses left</span>`;
  // The bill id already encodes the template and the people, so route,
  // recipient and the fiat/btc split are not repeated here. They are in the
  // registry and in `wrangler d1 execute ... SELECT * FROM bills`.
  return `<div class="billhead">
    <div><strong><code>${esc(b.id)}</code></strong>${
      b.active ? '' : ' <span class="dim">(inactive)</span>'
    }</div>
    <div>${runway}</div>
  </div>`;
}

/**
 * Bills, each with its own payments inlined underneath.
 *
 * Grouping this way is the point: a scheduled fiat payment and the btc
 * settlement it produces are two stages of one bill instance, and listing them
 * in separate global tables hid that completely.
 */
function billsSection(bills, checks, settlements) {
  const cards = bills.map((b) => {
    const mine = { c: checks.filter((x) => x.bill_id === b.id), s: settlements.filter((x) => x.bill_id === b.id) };
    const body =
      mine.c.length || mine.s.length
        ? `${fiatPayments(mine.c, settlements)}${btcSettlements(mine.s)}`
        : '<p class="dim" style="margin:10px 0 0">No payments yet for this bill.</p>';
    return `<div class="card">${billHeader(b)}${body}</div>`;
  });

  // Anything whose bill is missing or unresolved still has to appear: a check
  // booked before its bill existed carries a null bill_id, and silently
  // dropping it would hide work the cron is still going to do.
  const ids = new Set(bills.map((b) => b.id));
  const orphanChecks = checks.filter((x) => !ids.has(x.bill_id));
  const orphanSettlements = settlements.filter((x) => !ids.has(x.bill_id));
  if (orphanChecks.length || orphanSettlements.length) {
    cards.push(`<div class="card">
      <div class="billhead"><div><strong>not matched to a configured bill</strong></div>
      <div class="dim">booked before the bill existed, or its bill was removed</div></div>
      ${fiatPayments(orphanChecks, settlements)}${btcSettlements(orphanSettlements)}</div>`);
  }

  // Checked AFTER the orphan card is built, not before the loop: with no bills
  // configured but payments on record, an early return here would make that
  // work vanish from the page entirely.
  if (!cards.length) {
    return `<div class="empty card">No bills configured, so no receipt can produce a payment
      request. See docs/operations.md, &ldquo;Load a bill and its addresses&rdquo;.</div>`;
  }
  return cards.join('\n');
}

function configRow(label, value, ok) {
  const cls = ok === null ? 'dim' : ok ? 'yes' : 'no';
  return `<div class="cfg"><span class="dim">${esc(label)}</span> <span class="${cls}">${esc(value)}</span></div>`;
}

/**
 * @param {{rows: object[], bills?: object[], checks?: object[], settlements?: object[],
 *          dbOk: boolean, dbReason?: string, env: object}} input
 */
export function renderDashboard({
  rows = [],
  bills = [],
  checks = [],
  settlements = [],
  dbOk = true,
  dbReason = '',
  env = {},
}) {
  // Whether a notifier exists at all, which is what separates "nothing was
  // meant to be sent" from "a send failed and said nothing".
  const notifyConfigured = Boolean(String(env.NTFY_URL || '').trim());
  const testOn = Boolean(env.ENABLE_TEST_ROUTE && !['', '0', 'false'].includes(String(env.ENABLE_TEST_ROUTE).toLowerCase()));
  const banners = [];
  if (!dbOk) {
    const misnamed = /^d1_binding_misnamed:(.+)$/.exec(dbReason || '');
    banners.push(
      misnamed
        ? `<div class="banner warn"><strong>D1 binding is mis-named.</strong> Found a database bound as
           <code>${esc(misnamed[1])}</code>, but this Worker reads <code>env.DB</code>. Set
           <code>binding = "DB"</code> in <code>wrangler.toml</code> and redeploy.</div>`
        : `<div class="banner warn"><strong>No event log.</strong> D1 is not configured${
            dbReason ? ` (${esc(dbReason)})` : ''
          }. Email still works; nothing is being recorded. See docs/deployment.md, &ldquo;Create the database&rdquo;.</div>`,
    );
  }
  if (testOn) {
    banners.push(
      '<div class="banner warn"><strong>Test route is ON.</strong> Any sender can create a trigger. Set <code>ENABLE_TEST_ROUTE = ""</code> and redeploy when finished.</div>',
    );
  }
  // An exhausted list means the next bill cannot settle at all, so it is a
  // banner rather than a number buried in a table.
  // Lightning bills are excluded from both: they have no address list, so
  // "0 remaining" is their normal state rather than a problem.
  const onchainBills = bills.filter((b) => !b.ln_address);
  const empty = onchainBills.filter((b) => b.active && Number(b.remaining || 0) === 0);
  if (empty.length) {
    banners.push(
      `<div class="banner warn"><strong>Out of bitcoin addresses.</strong> ${empty
        .map((b) => `<code>${esc(b.id)}</code>`)
        .join(', ')} ${
        empty.length === 1 ? 'has' : 'have'
      } no unused addresses left. The next receipt cannot produce a payment request.
        Load more with <code>scripts/add-bill.mjs --append</code>.</div>`,
    );
  }
  const low = onchainBills.filter(
    (b) => b.active && Number(b.remaining || 0) > 0 && Number(b.remaining) <= 2,
  );
  if (low.length) {
    banners.push(
      `<div class="banner warn"><strong>Running low on addresses.</strong> ${low
        .map((b) => `<code>${esc(b.id)}</code> (${esc(b.remaining)})`)
        .join(', ')}.</div>`,
    );
  }
  // Manual forwards are classified `ignored`, so they are silent. Nothing else
  // would tell the operator that their forward was the problem.
  if (!env.PUBLIC_BASE_URL && settlements.length) {
    banners.push(
      `<div class="banner warn"><strong>No mark-paid link.</strong> <code>PUBLIC_BASE_URL</code>
        is unset, so notifications carry no way to confirm a payment and unpaid requests will be
        re-sent every day until they expire. Set it to this Worker's https hostname and
        redeploy.</div>`,
    );
  }
  const expired = settlements.filter((x) => x.status === 'expired');
  if (expired.length) {
    banners.push(
      `<div class="banner warn"><strong>${expired.length} payment request${
        expired.length === 1 ? '' : 's'
      } ran out of reminders.</strong> ${
        expired.length === 1 ? 'It was' : 'They were'
      } never marked paid and ${expired.length === 1 ? 'is' : 'are'} no longer being chased.
        Open the request to mark it paid or cancel it.</div>`,
    );
  }

  const forwarded = rows.filter((r) => String(r.reason || '').startsWith('manual_forward'));
  if (forwarded.length) {
    const billers = [
      ...new Set(
        forwarded
          .map((r) => /^manual_forward_of:(.+)$/.exec(r.reason || '')?.[1])
          .filter(Boolean),
      ),
    ];
    banners.push(
      `<div class="banner warn"><strong>${forwarded.length} message${
        forwarded.length === 1 ? ' was' : 's were'
      } forwarded by hand.</strong> Pressing Forward rewrites the <code>From</code> header to
        you and re-wraps the body, which strips the biller's identity and breaks its DKIM
        signature${
          billers.length ? ` (original sender: <code>${esc(billers.join(', '))}</code>)` : ''
        }. Such a message can never settle. Use a Gmail <em>filter</em> auto-forward, or change
        the notification address at the biller — see docs/deployment.md, &ldquo;Step 5&rdquo;.</div>`,
    );
  }

  const errored = rows.filter((r) => r.outcome === 'error');
  if (errored.length) {
    banners.push(
      `<div class="banner warn"><strong>${errored.length} message${
        errored.length === 1 ? '' : 's'
      } crashed the Worker.</strong> These are recorded but deliberately NOT notified — the
        routed address is public, so a crash that buzzed your phone would be a denial-of-service
        channel. Check <code>wrangler tail</code> for the stack. Last reason:
        <code>${esc(errored[0].reason || 'unknown')}</code>.</div>`,
    );
  }
  const abandoned = checks.filter((c) => c.status === 'abandoned');
  if (abandoned.length) {
    banners.push(
      `<div class="banner warn"><strong>${abandoned.length} deferred settlement${
        abandoned.length === 1 ? '' : 's'
      } gave up.</strong> The payment request was never delivered after repeated
        attempts, so ${abandoned.length === 1 ? 'this charge' : 'these charges'} will not settle
        on their own. Last error: <code>${esc(abandoned[0].last_error || 'unknown')}</code>.</div>`,
    );
  }
  if (!env.TRUSTED_AUTHSERV_IDS) {
    banners.push(
      '<div class="banner warn"><strong>No trusted authserv-id.</strong> Every completed receipt will be held. Read <code>observedAuthservId</code> from a log line and set <code>TRUSTED_AUTHSERV_IDS</code>.</div>',
    );
  }

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>pay for a friend</title>
<style>
  :root { color-scheme: light dark; --fg:#1f2328; --bg:#fff; --dim:#59636e; --line:#d1d9e0; --accent:#0969da; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#e6edf3; --bg:#0d1117; --dim:#9198a1; --line:#3d444d; --accent:#4493f8; }
  }
  * { box-sizing: border-box; }
  body { margin:0; padding:24px; background:var(--bg); color:var(--fg);
         font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif; }
  .wrap { max-width: 1100px; margin: 0 auto; }
  h1 { font-size:20px; margin:0 0 18px; font-weight:600; }
  h2.sect { font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:var(--dim);
            margin:28px 0 10px; font-weight:600; }
  h3.stage { font-size:12px; text-transform:uppercase; letter-spacing:.05em; color:var(--dim);
             margin:16px 0 6px; font-weight:600; }
  .card { border:1px solid var(--line); border-radius:8px; padding:14px 16px; margin-bottom:14px; }
  .billhead { display:flex; flex-wrap:wrap; gap:4px 18px; align-items:baseline;
              justify-content:space-between; }
  table.inner { min-width:0; }
  .sub { color:var(--dim); margin:0 0 20px; }
  .banner { padding:10px 14px; border-radius:6px; margin-bottom:12px; border:1px solid var(--line); }
  .banner.warn { border-color:#d4a72c; background:#fff8c5; color:#4d2d00; }
  .cfgs { display:flex; flex-wrap:wrap; gap:6px 20px; padding:12px 14px; border:1px solid var(--line);
          border-radius:6px; margin-bottom:20px; }
  .cfg { font-size:13px; }
  .scroll { overflow-x:auto; border:1px solid var(--line); border-radius:6px; }
  table { border-collapse:collapse; width:100%; min-width:760px; }
  th, td { text-align:left; padding:10px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:12px; text-transform:uppercase; letter-spacing:.04em; color:var(--dim); font-weight:600; }
  tr:last-child td { border-bottom:none; }
  .num { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
  .nowrap { white-space:nowrap; }
  .dim { color:var(--dim); font-size:12px; }
  .yes { color:#1a7f37; } .no { color:#cf222e; }
  .badge { display:inline-block; padding:1px 8px; border-radius:999px; font-size:12px; font-weight:600; }
  .empty { padding:32px; text-align:center; color:var(--dim); }
  .empty.card { padding:24px; }
  code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  footer { margin-top:20px; color:var(--dim); font-size:12px; }
</style>
</head><body><div class="wrap">
  <h1>pay for a friend</h1>
  ${banners.join('\n  ')}

  <h2 class="sect">configured bills</h2>
  ${billsSection(bills, checks, settlements)}

  <h2 class="sect">emails received</h2>
  <div class="scroll">
  ${
    rows.length
      ? `<table>
    <thead><tr>
      <th>Received</th><th>Outcome</th><th>Matched</th>
      <th class="num">Amount</th><th>From / subject</th><th>Result</th><th>ntfy</th>
    </tr></thead>
    <tbody>${rows.map((r) => row(r, notifyConfigured)).join('')}</tbody>
  </table>`
      : `<div class="empty">No messages recorded yet.${
          dbOk ? ' Send one to your routed address.' : ''
        }</div>`
  }
  </div>

  <h2 class="sect">settings</h2>
  <div class="cfgs">
    ${configRow('authserv', env.TRUSTED_AUTHSERV_IDS || 'unset', Boolean(env.TRUSTED_AUTHSERV_IDS))}
    ${configRow('ntfy', env.NTFY_URL ? 'configured' : 'disabled', Boolean(env.NTFY_URL))}
    ${configRow('archive', env.ARCHIVE_TO || 'unset', Boolean(env.ARCHIVE_TO))}
    ${configRow('test route', testOn ? 'ON' : 'off', testOn ? false : null)}
    ${configRow('events', dbOk ? `${rows.length} shown` : 'unavailable', dbOk)}
    ${configRow('rate', env.RATE_SOURCE || 'coinbase', true)}
    ${configRow(
      'spread',
      `${(Number(env.SPREAD_BPS || 200) / 100).toFixed(2)}% to ${env.SPREAD_FAVOURS || 'btc_payer'}`,
      true,
    )}
    ${configRow('bills', bills.length ? `${bills.length}` : 'none configured', bills.length > 0)}
    ${(() => {
      const waiting = checks.filter((c) => c.status === 'pending').length;
      return configRow('scheduled fiat', waiting ? `${waiting} waiting` : 'none waiting', null);
    })()}
    ${(() => {
      const unpaid = settlements.filter((x) => x.status === 'unpaid').length;
      return configRow('unpaid btc', unpaid ? `${unpaid}` : 'none', unpaid === 0 ? null : false);
    })()}
    ${configRow(
      'paid links',
      env.PUBLIC_BASE_URL ? 'enabled' : 'PUBLIC_BASE_URL unset',
      Boolean(env.PUBLIC_BASE_URL),
    )}
  </div>
</div></body></html>`;
}
