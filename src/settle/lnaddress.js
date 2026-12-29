/**
 * settle/lnaddress — PURE. Validates a Lightning Address and builds the URL
 * that resolves it.
 *
 * A Lightning Address (LUD-16) looks like an email address and is a pointer,
 * not a payment request: `paulo@walletofsatoshi.com` resolves to
 * `https://walletofsatoshi.com/.well-known/lnurlp/paulo`, which returns the
 * LNURL-pay parameters (LUD-06) from which an invoice is requested.
 *
 * Nothing here touches the network — see settle/lnurl.js for that.
 */

/**
 * LUD-16 restricts the username to `a-z0-9-_.`, lowercase. Uppercase is
 * rejected rather than folded: a Lightning Address is used as an opaque
 * identifier by the receiving service, and silently changing it could resolve
 * to a different account than the operator typed.
 */
const USER = /^[a-z0-9._-]{1,64}$/;

/**
 * A hostname with at least one dot and a plausible TLD. Deliberately strict:
 * the domain becomes a URL this Worker fetches, so an IP literal, `localhost`,
 * a port or a userinfo section has no business in it.
 */
const DOMAIN = /^(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})*\.[a-z]{2,63}$/;

/**
 * @param {string} address e.g. 'paulo@walletofsatoshi.com'
 * @returns {{ok: true, user: string, domain: string, url: string, address: string}
 *          | {ok: false, reason: string}}
 */
export function parseLnAddress(address) {
  if (typeof address !== 'string' || !address) return { ok: false, reason: 'not_a_string' };
  const raw = address.trim();
  if (/\s/.test(raw)) return { ok: false, reason: 'contains_whitespace' };
  if (raw !== raw.toLowerCase()) return { ok: false, reason: 'not_lowercase' };

  const at = raw.indexOf('@');
  if (at === -1 || raw.indexOf('@', at + 1) !== -1) return { ok: false, reason: 'need_exactly_one_at' };

  const user = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  if (!USER.test(user)) return { ok: false, reason: 'bad_username' };
  if (!DOMAIN.test(domain)) return { ok: false, reason: 'bad_domain' };
  // A dot-only or leading-dot username would produce a path-traversing URL.
  if (user.startsWith('.') || user.endsWith('.') || user.includes('..')) {
    return { ok: false, reason: 'bad_username' };
  }

  return {
    ok: true,
    user,
    domain,
    address: raw,
    // LUD-16: clearnet is https. Onion (.onion over http) is deliberately not
    // supported — a Worker cannot reach it anyway.
    url: `https://${domain}/.well-known/lnurlp/${user}`,
  };
}

/** Convenience predicate, for the loader script and invariants. */
export function isLnAddress(address) {
  return parseLnAddress(address).ok === true;
}
