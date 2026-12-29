/**
 * parse/forward — PURE. Recognises a manually forwarded message.
 *
 * Why this matters more than it looks
 * -----------------------------------
 * Pressing Forward in a mail client does two things that make the result
 * useless to this system:
 *
 *  1. It REWRITES the `From` header to the forwarder. The biller's identity
 *     survives only as quoted text in the body, so no pinned sender can match.
 *  2. It re-wraps the body, which destroys the biller's DKIM signature. Even if
 *     the identity could be recovered from the quoted header, nothing would
 *     authenticate it, so it could never settle.
 *
 * Together those mean a manual forward can never produce a payment request, no
 * matter what it contains. The only thing left worth doing is saying so
 * precisely, instead of letting the message fall through to the wildcard
 * diagnostic route and be reported as an unparseable test receipt.
 *
 * An AUTO-forward — a Gmail filter, or changing the notification address at the
 * biller — preserves both `From` and DKIM and adds no forwarded-message block,
 * so it is unaffected by any of this. That is the supported path.
 */
import { addressOf } from './fields.js';

/**
 * Markers the common clients write above a forwarded message.
 *
 * Deliberately narrow. A loose pattern would misfire on a biller template that
 * merely says "forwarded" somewhere, and a false positive here silently
 * discards a real receipt.
 */
const MARKERS = [
  /^-{2,}\s*forwarded message\s*-{2,}$/i, // Gmail
  /^begin forwarded message:?$/i, // Apple Mail
  /^-{2,}\s*original message\s*-{2,}$/i, // Outlook
];

/** How far past the marker to look for the quoted headers. */
const HEADER_WINDOW = 8;

/**
 * @param {string[]} lines whitespace-normalized body lines
 * @returns {{marker: string, from: string|null, subject: string|null}|null}
 *          null means "not a forward"
 */
export function detectForwardedMessage(lines = []) {
  const index = lines.findIndex((line) => MARKERS.some((re) => re.test(line.trim())));
  if (index === -1) return null;

  // The quoted headers sit immediately below the marker. Pull the original
  // sender out of them: it is the single most useful thing to report back,
  // because it names the route that WOULD have matched.
  let from = null;
  let subject = null;
  for (const line of lines.slice(index + 1, index + 1 + HEADER_WINDOW)) {
    if (from === null) {
      const m = /^from:\s*(.+)$/i.exec(line);
      if (m) {
        from = addressOf(m[1]);
        continue;
      }
    }
    if (subject === null) {
      const m = /^subject:\s*(.+)$/i.exec(line);
      if (m) subject = m[1].trim().slice(0, 200);
    }
  }

  return { marker: lines[index].trim().slice(0, 80), from, subject };
}

/**
 * The `reason` to report for a forwarded message.
 *
 * Names the original sender when it can be recovered, so the log line says
 * which biller was being forwarded rather than only that something was.
 */
export function forwardReason(detected) {
  return detected?.from ? `manual_forward_of:${detected.from}` : 'manual_forward_not_supported';
}

/** True for any reason produced by forwardReason. */
export function isForwardReason(reason) {
  return typeof reason === 'string' && reason.startsWith('manual_forward');
}
