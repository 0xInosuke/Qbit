// Offline comparison only. Never derive the chain or signing policy from an address.
import { keyPathScript } from './keypath.mjs';

const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

// BIP 350, restricted to canonical lowercase regtest v2 addresses with 32-byte programs.
export function decodeV2Address(address, network) {
  const hrp = network === 'qbit-regtest' ? 'qbcrt' : network === 'bitcoin-regtest' ? 'bcrt' : null;
  if (!hrp || typeof address !== 'string' || address.length !== hrp.length + 60 ||
      !address.startsWith(hrp + '1z')) throw new Error('Expected a v2 address on the selected network');

  const words = [...address.slice(hrp.length + 1)].map(c => alphabet.indexOf(c));
  if (words.includes(-1)) throw new Error('Invalid Bech32m character');
  const prefix = Buffer.from(hrp);
  let check = 1;
  for (const word of [...prefix.map(c => c >> 5), 0, ...prefix.map(c => c & 31), ...words]) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ word;
    for (let i = 0; i < generators.length; i++) if (top & (1 << i)) check ^= generators[i];
  }
  if (check !== 0x2bc830a3) throw new Error('Invalid Bech32m checksum');

  const script = [0x52, 32];
  let bits = 0, acc = 0;
  for (const word of words.slice(1, -6)) {
    acc = (acc << 5) | word;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      script.push((acc >>> bits) & 255);
    }
  }
  if (acc & 15) throw new Error('Nonzero Bech32m padding');
  return Buffer.from(script);
}

// Only the caller's trusted configuration can supply these two independent labels.
export function v2Policy(script, context) {
  if (!Buffer.isBuffer(script) || script.length !== 34 || script[0] !== 0x52 || script[1] !== 32)
    return 'unknown';
  if (context?.network === 'qbit-regtest' && context.policy === 'ml-dsa-65') return 'ml-dsa-65';
  if (context?.network === 'bitcoin-regtest' && context.policy === 'p2mr-draft') return 'p2mr-draft';
  return 'unknown';
}

// Check every previous output before handing a destination to the offline QBIT signer.
export function preflightV2Payment(address, inputs, context) {
  const destination = decodeV2Address(address, context?.network);
  if (!Array.isArray(inputs) || !inputs.length) throw new Error('Missing previous outputs');
  for (const { scriptPubKey, publicKey } of inputs) {
    if (v2Policy(scriptPubKey, context) !== 'ml-dsa-65') throw new Error('Expected QBIT wallet policy');
    if (publicKey?.type !== 'public' || !keyPathScript(publicKey).equals(scriptPubKey))
      throw new Error('Public key does not match previous output');
  }
  return destination;
}
