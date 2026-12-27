import { createHash } from 'node:crypto';

const sha = data => createHash('sha256').update(data).digest();
const id = hex => sha(sha(Buffer.from(hex, 'hex'))).reverse().toString('hex');
const reverse = hex => Buffer.from(hex, 'hex').reverse().toString('hex');
const little = (n, bytes) => reverse(n.toString(16).padStart(2 * bytes, '0'));
const byte = n => little(n, 1);
const destination = '5220' + '11'.repeat(32);
const change = '5220' + '22'.repeat(32);

// Serialize from the decoded fields independently of the inspection offsets.
// Witnesses are deterministic filler, never signatures or real keys.
export function fixture(count = 1, values = [250_000_000, 449_997_090]) {
  return {
    version: 2,
    locktime: 0,
    vin: Array.from({ length: count }, (_, i) => ({
      txid: byte(42 + i).repeat(32),
      vout: i + 2,
      scriptSig: { hex: '' },
      sequence: 0xfffffffd,
      txinwitness: [byte(i + 3).repeat(3309), byte(i + 7).repeat(1952)],
    })),
    vout: values.map((sats, n) => ({
      n, value: sats / 1e8, scriptPubKey: { hex: n === 0 ? destination : change },
    })),
  };
}

export function encode(tx, { marker = '0001', witnessHeader = '02fded0c', keyHeader = 'fda007' } = {}) {
  const version = little(tx.version, 4);
  const lock = little(tx.locktime, 4);
  const inputs = tx.vin.map(input =>
    reverse(input.txid) + little(input.vout, 4) + '00' + little(input.sequence, 4));
  const outputs = tx.vout.map(output => little(Math.round(output.value * 1e8), 8) + '22' + output.scriptPubKey.hex);
  const body = byte(inputs.length) + inputs.join('') + byte(outputs.length) + outputs.join('');
  const witnesses = tx.vin.map(({ txinwitness: [sig, key] }) => witnessHeader + sig + keyHeader + key);
  const stripped = version + body + lock;
  const hex = version + marker + body + witnesses.join('') + lock;
  const txid = id(stripped);
  const wtxid = id(hex);
  const size = hex.length / 2;
  const weight = 3 * stripped.length / 2 + size;
  const decoded = { ...tx, txid, hash: wtxid, size, weight, vsize: Math.ceil(weight / 4) };
  return { txid, wtxid, hex, decoded };
}
