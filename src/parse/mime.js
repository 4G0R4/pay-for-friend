/**
 * Minimal, dependency-free MIME reader. Runs unmodified on Cloudflare Workers
 * (no Node APIs). Operates on bytes via byte-exact "binary strings" so that each
 * leaf part is decoded with its OWN declared charset, which is the only way to
 * read mail from billers that mix us-ascii, utf-8 and quoted-printable.
 */

/** @param {Uint8Array} u8 */
export function bytesToBinary(u8) {
  let out = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
  }
  return out;
}

/** @param {string} s byte-exact binary string */
export function binaryToBytes(s) {
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 0xff;
  return u8;
}

/** Split a raw message into its header block and body, tolerating LF-only mail. */
function splitHeadersBody(raw) {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  let idx = -1;
  let len = 0;
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
    idx = crlf;
    len = 4;
  } else if (lf !== -1) {
    idx = lf;
    len = 2;
  }
  if (idx === -1) return { headerBlock: raw, body: '' };
  return { headerBlock: raw.slice(0, idx), body: raw.slice(idx + len) };
}

/**
 * Parse a header block into ordered [name, value] pairs, unfolding continuation
 * lines. Repeated headers are preserved in order — necessary because mail routed
 * through an ESP carries several DKIM-Signature and Return-Path headers and we
 * care which is which.
 */
export function parseHeaderBlock(headerBlock) {
  const pairs = [];
  const lines = headerBlock.split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    if (/^[ \t]/.test(line) && current) {
      current[1] += ' ' + line.trim();
      continue;
    }
    const m = /^([!-9;-~]+):[ \t]*(.*)$/.exec(line);
    if (m) {
      current = [m[1], m[2]];
      pairs.push(current);
    }
  }
  return pairs;
}

export function makeHeaders(pairs) {
  const lower = pairs.map(([k, v]) => [k.toLowerCase(), v]);
  return {
    pairs,
    get(name) {
      const n = name.toLowerCase();
      const hit = lower.find(([k]) => k === n);
      return hit ? hit[1] : null;
    },
    getAll(name) {
      const n = name.toLowerCase();
      return lower.filter(([k]) => k === n).map(([, v]) => v);
    },
  };
}

/** Parse `text/html; charset="utf-8"` into type + params. */
export function parseContentType(value) {
  if (!value) return { type: 'text/plain', params: {} };
  const parts = splitUnquoted(value, ';');
  const type = (parts.shift() || '').trim().toLowerCase();
  const params = {};
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq === -1) continue;
    const k = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if (v.startsWith('"')) {
      const end = v.indexOf('"', 1);
      v = end === -1 ? v.slice(1) : v.slice(1, end);
    }
    params[k] = v;
  }
  return { type: type || 'text/plain', params };
}

function splitUnquoted(s, sep) {
  const out = [];
  let buf = '';
  let inQ = false;
  for (const ch of s) {
    if (ch === '"') inQ = !inQ;
    if (ch === sep && !inQ) {
      out.push(buf);
      buf = '';
    } else buf += ch;
  }
  out.push(buf);
  return out;
}

function decodeQuotedPrintable(binary) {
  return binary
    .replace(/=(?:\r\n|\n|\r)/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function decodeBase64(binary) {
  const clean = binary.replace(/[^A-Za-z0-9+/=]/g, '');
  try {
    return atob(clean);
  } catch {
    return '';
  }
}

/** Decode a leaf part's bytes to text using its CTE and charset. */
function decodeLeaf(binary, encoding, charset) {
  const cte = (encoding || '7bit').trim().toLowerCase();
  let decoded = binary;
  if (cte === 'quoted-printable') decoded = decodeQuotedPrintable(binary);
  else if (cte === 'base64') decoded = decodeBase64(binary);

  const label = (charset || 'utf-8').trim().toLowerCase();
  const bytes = binaryToBytes(decoded);
  for (const candidate of [label, 'utf-8']) {
    try {
      return new TextDecoder(candidate, { fatal: false }).decode(bytes);
    } catch {
      /* unknown label — fall through to utf-8 */
    }
  }
  return decoded;
}

function parseNode(raw, depth) {
  const { headerBlock, body } = splitHeadersBody(raw);
  const headers = makeHeaders(parseHeaderBlock(headerBlock));
  const ct = parseContentType(headers.get('content-type'));

  if (ct.type.startsWith('multipart/') && ct.params.boundary && depth < 10) {
    const delim = '--' + ct.params.boundary;
    const segments = body.split(delim);
    // segments[0] is the preamble; a trailing "--" marks the epilogue.
    const children = [];
    for (let i = 1; i < segments.length; i++) {
      let seg = segments[i];
      if (seg.startsWith('--')) break;
      seg = seg.replace(/^\r?\n/, '');
      children.push(parseNode(seg, depth + 1));
    }
    return { headers, contentType: ct.type, params: ct.params, children, text: null };
  }

  return {
    headers,
    contentType: ct.type,
    params: ct.params,
    children: [],
    text: decodeLeaf(body, headers.get('content-transfer-encoding'), ct.params.charset),
  };
}

/**
 * @param {Uint8Array|string} input raw RFC822 message
 * @returns {{headers: ReturnType<typeof makeHeaders>, root: object}}
 */
export function parseEml(input) {
  const raw = typeof input === 'string' ? input : bytesToBinary(input);
  const root = parseNode(raw, 0);
  return { headers: root.headers, root };
}

/** Depth-first leaf parts. */
export function leaves(node, acc = []) {
  if (!node.children.length) {
    acc.push(node);
    return acc;
  }
  for (const c of node.children) leaves(c, acc);
  return acc;
}

/** First leaf of a given content type, or null. */
export function partOfType(root, type) {
  return leaves(root).find((l) => l.contentType === type) || null;
}
