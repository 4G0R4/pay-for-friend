/**
 * Shared-secret checks for the Vercel-only HTTP endpoints.
 *
 * Both the cron route and the inbound-mail webhook are reachable on the public
 * internet with no other gate, so each carries its own bearer secret. An unset
 * secret is refused rather than treated as "no auth needed".
 *
 * The comparison is constant-time so a wrong guess cannot be narrowed down by
 * timing. Length is not hidden, which is fine: the secret is a random token,
 * not a password a human types.
 */

export function timingSafeEqualString(a, b) {
  const left = new TextEncoder().encode(String(a));
  const right = new TextEncoder().encode(String(b));
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function bearerMatches(request, secret) {
  const header = request.headers.get('authorization') || '';
  return timingSafeEqualString(header, `Bearer ${secret}`);
}
