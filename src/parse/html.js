/**
 * HTML -> lines, tuned for biller receipts. These are table-based emails where
 * the label and its value live in adjacent cells, so closing cell/row tags must
 * become line breaks: that adjacency is what the field extractors rely on.
 */

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘',
  ldquo: '“', rdquo: '”', hellip: '…', copy: '©',
  reg: '®', trade: '™', cent: '¢', pound: '£', deg: '°',
};

export function unescapeEntities(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (m, name) => {
      const hit = NAMED[name.toLowerCase()];
      return hit === undefined ? m : hit;
    });
}

function safeCodePoint(n) {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return '';
  try {
    return String.fromCodePoint(n);
  } catch {
    return '';
  }
}

/** Collapse all whitespace (including nbsp) to single spaces and trim. */
export function normalizeSpace(s) {
  return s.replace(/[\s ​‌‍﻿]+/g, ' ').trim();
}

/**
 * @param {string} html
 * @returns {string[]} non-empty, whitespace-normalized lines
 */
export function htmlToLines(html) {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  // Block boundaries become line breaks so label/value adjacency survives.
  s = s.replace(/<\s*(br|hr)\s*\/?\s*>/gi, '\n');
  s = s.replace(/<\s*\/\s*(td|th|tr|p|div|li|h[1-6]|table|tbody|thead|caption|blockquote|span)\s*>/gi, '\n');
  s = s.replace(/<[^>]*>/g, ' ');
  s = unescapeEntities(s);
  return s
    .split('\n')
    .map(normalizeSpace)
    .filter((l) => l.length > 0);
}

/**
 * text/plain -> lines.
 *
 * URL-only lines are dropped by default: ESP templates put a tracking link
 * under every element and they drown the fields the extractors look for.
 *
 * `keepUrls` turns that off, for routes where the URL IS the payload — a Gmail
 * forwarding confirmation is nothing but a link. Opt-in per route
 * (`keep_urls: true`) rather than a global change, so no biller parser's input
 * shifts underneath it.
 */
export function textToLines(text, { keepUrls = false } = {}) {
  return text
    .split(/\r?\n/)
    .map(normalizeSpace)
    .filter((l) => l.length > 0 && (keepUrls || !/^https?:\/\//i.test(l)));
}
