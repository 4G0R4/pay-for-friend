/**
 * settle/address — PURE bech32/bech32m checksum verification.
 *
 * Why this exists at all: a destination address is 42 characters of noise that
 * no human proof-reads. A single transposed character in the registry sends
 * real money to an address nobody holds the key to, unrecoverably. Bech32
 * carries a checksum that catches exactly that class of mistake, so we verify
 * it — in CI (see test/invariants.test.js) and again before any URI is built.
 *
 * Only bech32/bech32m (`bc1...`) is accepted. Legacy base58check addresses
 * (`1...`, `3...`) need SHA-256, which is only available asynchronously in a
 * Worker (crypto.subtle) and would make this module impure. Every wallet in
 * current use generates bech32, so the constraint costs nothing and keeps the
 * checksum check synchronous and dependency-free.
 *
 * Implements BIP-173 (bech32) and BIP-350 (bech32m) verification only. There is
 * no encoder here, and never any key material — this module cannot produce an
 * address, only reject a malformed one.
 */

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

/** BIP-173 constant for witness v0; BIP-350 constant for v1+. */
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

/** Human-readable parts we accept, and the network each denotes. */
export const NETWORKS = Object.freeze({ bc: 'mainnet', tb: 'testnet', bcrt: 'regtest' });

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((top >> i) & 1) chk ^= GENERATOR[i];
    }
  }
  return chk;
}

function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

/** 5-bit groups -> 8-bit bytes, rejecting any non-canonical padding. */
function convertBits(data, from, to) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || value >> from !== 0) return null;
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  // Leftover bits must be zero padding only, and fewer than one output unit.
  if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) return null;
  return out;
}

/**
 * @param {string} address
 * @returns {{ok: true, network: string, witnessVersion: number, programLength: number}
 *          | {ok: false, reason: string}}
 */
export function verifyAddress(address) {
  if (typeof address !== 'string' || address.length === 0) {
    return { ok: false, reason: 'not_a_string' };
  }
  // Name the likely mistake. A legacy address is the one thing a registry
  // author is most likely to paste, and reporting it as "mixed case" would send
  // them hunting for the wrong problem.
  if (/^[13][a-km-zA-HJ-NP-Z1-9]{24,33}$/.test(address)) {
    return { ok: false, reason: 'legacy_base58_not_supported' };
  }

  // Mixed case is forbidden outright by BIP-173: the checksum is case-folded, so
  // allowing it would let two different strings share one checksum.
  const hasLower = /[a-z]/.test(address);
  const hasUpper = /[A-Z]/.test(address);
  if (hasLower && hasUpper) return { ok: false, reason: 'mixed_case' };
  const addr = address.toLowerCase();

  if (addr.length < 14 || addr.length > 90) return { ok: false, reason: 'bad_length' };
  if (!/^[\x21-\x7e]+$/.test(addr)) return { ok: false, reason: 'non_printable' };

  const sep = addr.lastIndexOf('1');
  if (sep < 1) return { ok: false, reason: 'no_separator' };
  const hrp = addr.slice(0, sep);
  const dataPart = addr.slice(sep + 1);
  if (!Object.prototype.hasOwnProperty.call(NETWORKS, hrp)) {
    return { ok: false, reason: `unknown_hrp:${hrp}` };
  }
  // 6 checksum characters plus at least the witness version and a program.
  if (dataPart.length < 7) return { ok: false, reason: 'data_too_short' };

  const data = [];
  for (const c of dataPart) {
    const idx = CHARSET.indexOf(c);
    if (idx === -1) return { ok: false, reason: `bad_char:${c}` };
    data.push(idx);
  }

  const witnessVersion = data[0];
  if (witnessVersion > 16) return { ok: false, reason: 'bad_witness_version' };

  // Witness v0 uses bech32; every later version uses bech32m. Checking only one
  // of the two would accept an address the network will not relay.
  const expected = witnessVersion === 0 ? BECH32_CONST : BECH32M_CONST;
  if (polymod([...hrpExpand(hrp), ...data]) !== expected) {
    return { ok: false, reason: 'bad_checksum' };
  }

  const program = convertBits(data.slice(1, -6), 5, 8);
  if (!program) return { ok: false, reason: 'bad_padding' };
  if (program.length < 2 || program.length > 40) return { ok: false, reason: 'bad_program_length' };
  if (witnessVersion === 0 && program.length !== 20 && program.length !== 32) {
    return { ok: false, reason: 'bad_v0_program_length' };
  }
  if (witnessVersion === 1 && program.length !== 32) {
    return { ok: false, reason: 'bad_v1_program_length' };
  }

  return {
    ok: true,
    network: NETWORKS[hrp],
    witnessVersion,
    programLength: program.length,
  };
}

/**
 * Verify the bech32 checksum of any bech32 string, without assuming it is a
 * segwit address.
 *
 * Exported for BOLT11 invoices, which are bech32 but carry tagged fields rather
 * than a witness program, and which explicitly lift the 90-character limit.
 * Catches a truncated or mangled invoice before it reaches a wallet.
 */
export function verifyBech32Checksum(value) {
  if (typeof value !== 'string' || value.length < 8) return false;
  const s = value.toLowerCase();
  const sep = s.lastIndexOf('1');
  if (sep < 1 || sep + 7 > s.length) return false;
  const hrp = s.slice(0, sep);
  if (!/^[\x21-\x7e]+$/.test(hrp)) return false;
  const data = [];
  for (const c of s.slice(sep + 1)) {
    const idx = CHARSET.indexOf(c);
    if (idx === -1) return false;
    data.push(idx);
  }
  return polymod([...hrpExpand(hrp), ...data]) === BECH32_CONST;
}

/** Convenience predicate for registry filtering. */
export function isValidAddress(address) {
  return verifyAddress(address).ok === true;
}
