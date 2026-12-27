// Offline signing for the isolated Qbit witness-v2 lab. Amounts are integer
// satoshis. Callers supply the actual prevouts from a trusted local node.
import { createHash, createPublicKey, sign } from 'node:crypto';
import { MAX_MONEY } from './bitcoin-rules.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest();
const buf = (...bytes) => Buffer.from(bytes);
const tag = sha('TapSighash');
const domain = Buffer.from('Qbit/ML-DSA-65/v1\0','ascii');
const spkiPrefix = Buffer.from('308207b2300b0609608648016503040312038207a100','hex');

function u32(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError('Invalid uint32');
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
}

function amount(value) {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_MONEY) throw new RangeError('Invalid satoshi amount');
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
}

function compact(n) {
  if (n < 253) return buf(n);
  if (n > 65535) throw new RangeError('Oversized vector');
  return buf(253, n & 255, n >>> 8);
}

function vector(bytes) {
  return Buffer.concat([compact(bytes.length), bytes]);
}

function rawKey(key) {
  if (key?.asymmetricKeyType !== 'ml-dsa-65') throw new TypeError('Expected ML-DSA-65 key');
  const publicKey = key.type === 'public' ? key : createPublicKey(key);
  const der = publicKey.export({type:'spki',format:'der'});
  if (der.length !== spkiPrefix.length + 1952 || !der.subarray(0,spkiPrefix.length).equals(spkiPrefix)) {
    throw new Error('Unexpected public key encoding');
  }
  return der.subarray(spkiPrefix.length);
}

const program = raw => Buffer.concat([buf(0x52,32),sha(raw)]);

export function keyPathScript(key) {
  return program(rawKey(key));
}

// Version 2 transaction, BIP341 SIGHASH_DEFAULT, no annex. Every signature
// commits to every input, its previous output and sequence, and every output.
// Only Qbit lab key paths are accepted. This helper never broadcasts a payment.
export function signPayment({inputs,outputs,feeSats,lockTime=0}) {
  if (![inputs, outputs].every(list => Array.isArray(list) && list.length >= 1 && list.length <= 65535)) {
    throw new RangeError('Expected nonempty input and output lists');
  }
  amount(feeSats);
  const version = u32(2);
  const lock = u32(lockTime);
  const used = new Set();
  let totalIn = 0n, totalOut = 0n;
  const spent = Array.from(inputs, ({txid,vout,amountSats,scriptPubKey,privateKey,sequence=0xfffffffd}) => {
    if (typeof txid !== 'string' || !/^[a-f0-9]{64}$/i.test(txid) || vout === 0xffffffff) {
      throw new TypeError('Invalid previous output');
    }
    const outpoint = Buffer.concat([Buffer.from(txid,'hex').reverse(),u32(vout)]);
    const id = outpoint.toString('hex');
    if (used.has(id)) throw new Error('Duplicate previous output');
    used.add(id);
    if (privateKey?.type !== 'private') throw new TypeError('Expected a private signing key');
    const raw = rawKey(privateKey);
    if (!program(raw).equals(scriptPubKey)) throw new Error('Key does not match previous output');
    const value = amount(amountSats);
    totalIn += amountSats;
    return {outpoint,value,script:vector(scriptPubKey),sequence:u32(sequence),privateKey,raw};
  });
  const payments = Array.from(outputs, ({scriptPubKey,amountSats}) => {
    if (!Buffer.isBuffer(scriptPubKey) || scriptPubKey.length !== 34 ||
        scriptPubKey[0] !== 0x52 || scriptPubKey[1] !== 32) throw new Error('Expected a Qbit lab destination');
    const value = amount(amountSats);
    totalOut += amountSats;
    return Buffer.concat([value,vector(scriptPubKey)]);
  });
  if (totalIn > MAX_MONEY || totalIn !== totalOut + feeSats) throw new Error('Payment and fee do not balance');
  const inputHash = field => sha(Buffer.concat(spent.map(input => input[field])));
  const common = Buffer.concat([tag,tag,buf(0,0),version,lock,inputHash('outpoint'),inputHash('value'),
    inputHash('script'),inputHash('sequence'),sha(Buffer.concat(payments)),buf(0)]);
  const vin = spent.flatMap(input => [input.outpoint,buf(0),input.sequence]);
  const witnesses = spent.flatMap(({raw,privateKey}, i) => {
    const digest = sha(Buffer.concat([common,u32(i)]));
    const signature = sign(null,Buffer.concat([domain,digest]),privateKey);
    if (signature.length !== 3309) throw new Error('Unexpected signature size');
    return [buf(2),vector(signature),vector(raw)];
  });
  return Buffer.concat([version,buf(0,1),compact(spent.length),...vin,
    compact(payments.length),...payments,...witnesses,lock]).toString('hex');
}
