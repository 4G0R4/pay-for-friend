/**
 * Gmail forwarding confirmation.
 *
 * Not a biller. This is the message Gmail sends to a DESTINATION address when
 * someone asks Gmail to auto-forward to it, and it has to be confirmed by
 * clicking a link before forwarding starts.
 *
 * It exists here to break a chicken-and-egg problem in setup: the moment the
 * routing rule points `bills@…` at this Worker, the Worker swallows that
 * confirmation and the forwarding can never be enabled. The old answer was to
 * re-point the routing rule at a human inbox, confirm, then switch it back.
 * Parsing it instead means the link lands on your phone.
 *
 * ## Two links, and only one of them is right
 *
 * Gmail includes both a confirm link (`/mail/vf-…`) and a cancel link
 * (`/mail/uf-…`), in that order, in the same body. They differ by two
 * characters. Taking "the first URL" would work today and silently break into
 * *cancelling* the forwarding if Google ever reorders the template, so the
 * confirm link is identified by its path, never by position. The cancel link is
 * extracted too — solely so a test can prove the two are told apart — and is
 * deliberately never surfaced in a notification.
 */
export const id = 'gmail-forwarding';

/** Path prefixes Gmail uses. `vf` verifies forwarding; `uf` un-verifies it. */
const CONFIRM_PATH = '/mail/vf-';
const CANCEL_PATH = '/mail/uf-';

const EMAIL = '[^\\s<>@"\']+@[^\\s<>@"\',.]+(?:\\.[^\\s<>@"\',.]+)+';

function urlsIn(text) {
  return String(text).match(/https:\/\/[^\s<>"')]+/gi) || [];
}

/** Drop trailing punctuation a sentence may have glued onto a URL. */
function trimUrl(url) {
  return url.replace(/[.,;:)\]}>'"]+$/, '');
}

export function parse({ text, route }) {
  const hosts = (route?.confirm_url_hosts || []).map((h) => h.toLowerCase());

  const links = { confirm: null, cancel: null };
  for (const raw of urlsIn(text)) {
    let url;
    try {
      url = new URL(trimUrl(raw));
    } catch {
      continue;
    }
    // Only ever consider a URL on a pinned host. Everything else in the body —
    // the support.google.com help link, anything a template change adds — is
    // not a candidate for the tappable target.
    if (!hosts.includes(url.hostname.toLowerCase())) continue;
    if (!links.confirm && url.pathname.startsWith(CONFIRM_PATH)) links.confirm = url.toString();
    else if (!links.cancel && url.pathname.startsWith(CANCEL_PATH)) links.cancel = url.toString();
  }

  if (!links.confirm) return { ok: false, reason: 'no_confirmation_link' };

  // Who asked, and where it would forward to. Both are quoted in the
  // notification: "confirm forwarding" means nothing without them, and an
  // unexpected requester is the signal that something is off.
  const requested = new RegExp(
    `(${EMAIL})\\s+has requested to automatically forward mail to your email\\s+address\\s+(${EMAIL})`,
    'i',
  ).exec(text);

  if (!requested) return { ok: false, reason: 'requester_unparseable' };

  return {
    ok: true,
    facts: {
      kind: 'verification',
      action: 'confirm_gmail_forwarding',
      requester: requested[1].toLowerCase(),
      target: requested[2].toLowerCase(),
      confirm_url: links.confirm,
      // Parsed to prove it was distinguished from the confirm link. Never
      // presented: one tap on it would cancel the forwarding.
      cancel_url: links.cancel,
    },
  };
}
