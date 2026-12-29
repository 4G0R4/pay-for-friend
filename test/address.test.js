import { describe, it, expect } from 'vitest';
import { verifyAddress, isValidAddress } from '../src/settle/address.js';

/**
 * Vectors from BIP-173 (bech32) and BIP-350 (bech32m). These exist precisely
 * because a hand-rolled checksum that "looks right" accepts addresses the
 * network will not relay, and funds sent to one are gone.
 */
describe('verifyAddress: valid', () => {
  const cases = [
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'mainnet', 0, 20],
    ['BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4', 'mainnet', 0, 20],
    ['bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3', 'mainnet', 0, 32],
    ['bc1pmfr3p9j00pfxjh0zmgp99y8zftmd3s5pmedqhyptwy6lm87hf5sspknck9', 'mainnet', 1, 32],
    ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0', 'mainnet', 1, 32],
    ['tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7', 'testnet', 0, 32],
  ];
  for (const [address, network, version, programLength] of cases) {
    it(`accepts ${address.slice(0, 16)}…`, () => {
      expect(verifyAddress(address)).toEqual({
        ok: true,
        network,
        witnessVersion: version,
        programLength,
      });
    });
  }
});

describe('verifyAddress: rejected', () => {
  const cases = [
    // A single transposed character. This is the mistake the checksum exists
    // for, and the one most likely to happen when loading a list by hand.
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', 'bad_checksum'],
    ['bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv4', 'bad_checksum'],
    // Witness v0 carrying a bech32m checksum. Checking only one of the two
    // constants would let through an address the network rejects.
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh', 'bad_checksum'],
    // BIP-350's "invalid character in checksum": 'o' is not in the bech32
    // charset at all, so it is caught before the checksum is even computed.
    ['bc1p38j9r5y49hruaue7wxjce0updqjuyyx0kh56v8s25huc6995vvpql3jow4', 'bad_char:o'],
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kV8f3t4', 'mixed_case'],
    ['1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', 'legacy_base58_not_supported'],
    ['3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', 'legacy_base58_not_supported'],
    ['xy1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'unknown_hrp:xy'],
    ['bc1rw5uspcuh', 'bad_length'],
    ['', 'not_a_string'],
  ];
  for (const [address, reason] of cases) {
    it(`rejects ${address.slice(0, 20) || '(empty)'} as ${reason}`, () => {
      expect(verifyAddress(address)).toEqual({ ok: false, reason });
    });
  }

  it('rejects a witness version above 16', () => {
    // 'bc1' + data whose first character decodes above 16.
    expect(verifyAddress('bc1lqw508d6qejxtdg4y5r3zarvary0c5xw7k').ok).toBe(false);
  });

  it('rejects non-strings', () => {
    for (const bad of [null, undefined, 42, {}, []]) {
      expect(isValidAddress(bad)).toBe(false);
    }
  });
});
