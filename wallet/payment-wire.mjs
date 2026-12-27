// Inspect only the fixed payment template used by reviewqbit. Core validates
// signatures. The status reader checks that the wallet and wire bytes agree.
import { createHash } from 'node:crypto';
import { COIN, MAX_MONEY } from '../core/bitcoin-rules.mjs';

const INPUT_BYTES = 41;  // Outpoint, empty scriptSig and sequence.
const OUTPUT_BYTES = 43; // Value and length-prefixed witness-v2 program.
const SIGNATURE_BYTES = 3309;
const PUBLIC_KEY_BYTES = 1952;
const WITNESS_BYTES = 1 + 3 + SIGNATURE_BYTES + 3 + PUBLIC_KEY_BYTES;
const sha256 = bytes => createHash('sha256').update(bytes).digest();
const identifier = bytes => sha256(sha256(bytes)).reverse().toString('hex');

function check(ok) {
  if (!ok) throw new Error('Cannot verify the reviewed payment bytes');
}

function checkWitness(raw, offset, items) {
  check(Array.isArray(items) && items.length === 2 && raw[offset] === 2);
  let cursor = offset + 1;
  for (const [index, size] of [SIGNATURE_BYTES, PUBLIC_KEY_BYTES].entries()) {
    // Both lengths require the canonical three-byte CompactSize encoding.
    check(raw[cursor] === 0xfd && raw.readUInt16LE(cursor + 1) === size);
    cursor += 3;
    check(items[index] === raw.toString('hex', cursor, cursor + size));
    cursor += size;
  }
}

function readInput(raw, offset, input) {
  const txid = Buffer.from(raw.subarray(offset, offset + 32)).reverse().toString('hex');
  const vout = raw.readUInt32LE(offset + 32);
  check(input?.txid === txid && input.vout === vout && vout !== 0xffffffff);
  check(!Object.hasOwn(input, 'coinbase') && raw[offset + 36] === 0 && input.scriptSig?.hex === '');
  check(raw.readUInt32LE(offset + 37) === 0xfffffffd && input.sequence === 0xfffffffd);
  return { txid, vout };
}

function readOutput(raw, offset, output, index) {
  const value = raw.readBigUInt64LE(offset);
  check(value >= 330n && value <= MAX_MONEY && output?.n === index);
  const sats = Number(value);
  check(output.value === sats / Number(COIN) && raw[offset + 8] === 34);
  const script = raw.toString('hex', offset + 9, offset + OUTPUT_BYTES);
  check(script.startsWith('5220') && output.scriptPubKey?.hex === script);
  return { sats, script };
}

export function inspectPayment(record, txid) {
  const tx = record?.decoded;
  check(typeof txid === 'string' && /^[a-f0-9]{64}$/.test(txid));
  check(record?.txid === txid && tx?.txid === txid && tx.version === 2 && tx.locktime === 0);
  const { vin, vout } = tx;
  check(Array.isArray(vin) && vin.length >= 1 && vin.length <= 73);
  check(Array.isArray(vout) && (vout.length === 1 || vout.length === 2));

  // All counts fit in one byte. Bound the payload before decoding any hex.
  const firstInput = 7; // Version, marker, flag and input count.
  const firstOutput = firstInput + INPUT_BYTES * vin.length + 1;
  const firstWitness = firstOutput + OUTPUT_BYTES * vout.length;
  const size = firstWitness + WITNESS_BYTES * vin.length + 4;
  check(tx.size === size && typeof record.hex === 'string' && record.hex.length === 2 * size);
  check(/^[a-f0-9]+$/.test(record.hex) && (tx.hex === undefined || tx.hex === record.hex));
  const raw = Buffer.from(record.hex, 'hex');
  check(raw.readUInt32LE(0) === 2 && raw.readUInt32LE(size - 4) === 0);
  check(raw[4] === 0 && raw[5] === 1 && raw[6] === vin.length && raw[firstOutput - 1] === vout.length);

  const stripped = Buffer.concat([raw.subarray(0, 4), raw.subarray(6, firstWitness), raw.subarray(-4)]);
  const weight = 3 * stripped.length + size;
  const vsize = Math.ceil(weight / 4);
  check(weight <= 400_000 && tx.weight === weight && tx.vsize === vsize);
  const wtxid = identifier(raw);
  check(identifier(stripped) === txid && wtxid === tx.hash && wtxid === record.wtxid);

  const used = new Set();
  const inputs = Array.from(vin, (entry, i) => {
    const input = readInput(raw, firstInput + INPUT_BYTES * i, entry);
    const outpoint = input.txid + ':' + input.vout;
    check(!used.has(outpoint));
    used.add(outpoint);
    checkWitness(raw, firstWitness + WITNESS_BYTES * i, entry.txinwitness);
    return input;
  });
  const outputs = Array.from(vout, (entry, i) => readOutput(raw, firstOutput + OUTPUT_BYTES * i, entry, i));
  check(outputs[0].script !== outputs[1]?.script);
  check(outputs[0].sats + (outputs[1]?.sats ?? 0) <= Number(MAX_MONEY));
  return { wtxid, inputs, outputs, vsize };
}
