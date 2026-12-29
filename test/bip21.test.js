import { describe, it, expect } from 'vitest';
import { buildBip21, formatBtc, formatSats, SATS_PER_BTC } from '../src/settle/bip21.js';

const ADDR = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';

describe('formatBtc', () => {
  it('renders exact decimals, never exponential notation', () => {
    // The failure that matters: Number(1e-7).toString() is "1e-7", which no
    // wallet parses, so a small amount would silently become unpayable.
    expect(formatBtc(10)).toBe('0.0000001');
    expect(String(10 / SATS_PER_BTC)).toContain('e-');
    expect(formatBtc(1)).toBe('0.00000001');
    expect(formatBtc(999)).toBe('0.00000999');
    expect(formatBtc(779612)).toBe('0.00779612');
    expect(formatBtc(SATS_PER_BTC)).toBe('1');
    expect(formatBtc(123456789)).toBe('1.23456789');
  });

  it('refuses anything that is not whole sats', () => {
    expect(formatBtc(1.5)).toBeNull();
    expect(formatBtc(-1)).toBeNull();
    expect(formatBtc(NaN)).toBeNull();
  });
});

describe('formatSats', () => {
  it('groups thousands for display', () => {
    expect(formatSats(779612)).toBe('779,612');
    expect(formatSats(1000)).toBe('1,000');
    expect(formatSats(999)).toBe('999');
  });
});

describe('buildBip21', () => {
  it('builds a URI a wallet can consume', () => {
    const { ok, uri } = buildBip21({ address: ADDR, sats: 779612 });
    expect(ok).toBe(true);
    expect(uri).toBe(`bitcoin:${ADDR}?amount=0.00779612`);
  });

  it('percent-encodes label and message', () => {
    const { uri } = buildBip21({
      address: ADDR,
      sats: 1000,
      label: 'Alice (proxy)',
      message: 'scmu 697.11 USD conf 200734285107',
    });
    expect(uri).toContain('label=Alice%20%28proxy%29');
    expect(uri).toContain('message=scmu%20697.11%20USD%20conf%20200734285107');
    // No raw spaces, quotes or newlines can reach a header value.
    expect(uri).toMatch(/^[\x21-\x7e]+$/);
  });

  it('refuses an address that fails its checksum', () => {
    const bad = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5';
    expect(buildBip21({ address: bad, sats: 1000 })).toEqual({
      ok: false,
      reason: 'address:bad_checksum',
    });
  });

  it('refuses a zero or fractional amount', () => {
    expect(buildBip21({ address: ADDR, sats: 0 }).reason).toBe('amount_zero');
    expect(buildBip21({ address: ADDR, sats: 1.5 }).reason).toBe('amount_not_integer_sats');
  });

  it('lowercases an uppercase address', () => {
    const { uri } = buildBip21({ address: ADDR.toUpperCase(), sats: 1000 });
    expect(uri).toBe(`bitcoin:${ADDR}?amount=0.00001`);
  });

  it('omits amount entirely when none is given', () => {
    expect(buildBip21({ address: ADDR }).uri).toBe(`bitcoin:${ADDR}`);
  });

  it('never emits a req- parameter', () => {
    // A `req-` parameter a wallet does not understand obliges it to refuse the
    // whole URI, so we must never produce one.
    const { uri } = buildBip21({ address: ADDR, sats: 1000, label: 'x', message: 'y' });
    expect(uri).not.toMatch(/[?&]req-/);
  });
});
