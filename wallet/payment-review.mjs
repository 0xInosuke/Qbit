// The review RPC exposes a fixed witness-v2 payment template. Reconstruct
// the non-witness transaction and the wallet's review identifier separately.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readRequests,requestAmount} from './requests.mjs';
import {lookup} from './reservations.mjs';

const hash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const address=value=>typeof value==='string' && /^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/.test(value);
const fields=['review_id','tip','txid','recipient','amount','fee_rate','fee','change','change_address','inputs','vsize','coins','sent'];
const scale=100_000_000,limit=21_000_000*scale;
const sha=data=>createHash('sha256').update(data).digest();
const doubleHash=parts=>sha(sha(Buffer.concat(parts))).reverse().toString('hex');
const little=hex=>Buffer.from(hex,'hex').reverse();
const byte=value=>Buffer.from([value]);
function check(ok) {
  if (!ok) throw new Error('Payment review could not be verified');
}
function exact(object,names) {
  check(object && Object.getPrototypeOf(object)===Object.prototype &&
    Object.keys(object).length===names.length && names.every(k=>Object.hasOwn(object,k)));
}
function sats(value) {
  check(Number.isFinite(value) && value>=0 && !Object.is(value,-0));
  const n=Math.round(value*scale);
  check(Number.isSafeInteger(n) && n<=limit && n/scale===value);
  return n;
}
function u32(n) {
  const b=Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}
function i64(n) {
  const b=Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n));
  return b;
}
function text(value) {
  // Both strings are restricted to fewer than 253 ASCII bytes.
  return Buffer.concat([byte(value.length),Buffer.from(value,'ascii')]);
}
function program(info,expected) {
  check(info?.address===expected && info.iswitness===true && info.witness_version===2 &&
    hash(info.witness_program) && info.scriptPubKey==='5220'+info.witness_program);
  return Buffer.from(info.scriptPubKey,'hex');
}

export async function readPaymentReview(rpc,wallet,{name,datadir,args}) {
  const [recipient,decimal,rate]=args;
  check(typeof name==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name));
  check(address(recipient) && Number.isSafeInteger(rate) && rate>0 && rate<=0x7fffffff);
  const amount=requestAmount(decimal);
  await readRequests(wallet,datadir);
  const tip=await rpc('getbestblockhash');
  check(hash(tip));
  const destination=await rpc('validateaddress',recipient);
  check(destination?.isvalid===true);
  const payScript=program(destination,recipient);
  const review=await wallet('reviewqbit',recipient,decimal,rate);
  exact(review,fields);
  check(review.sent===false && review.tip===tip && hash(review.review_id) && hash(review.txid) &&
    review.recipient===recipient && sats(review.amount)===amount && review.fee_rate===rate);
  const {inputs,vsize,coins}=review;
  check(Number.isSafeInteger(inputs) && inputs>0 && inputs<=73 && Array.isArray(coins) && coins.length===inputs);
  const fee=sats(review.fee),change=sats(review.change);
  // Witness v2 outputs occupy 43 bytes. At the lab's default dust rate,
  // change below 330 sats after its output fee is folded into the fee.
  const stripped=10+41*inputs+43*(change?2:1);
  const weight=4*stripped+2+inputs*(1+3+3309+3+1952);
  check(weight<=400_000 && vsize===Math.ceil(weight/4) && amount>=330);
  const extra=fee-rate*vsize;
  check(change ? change>=330 && extra===0 : extra>=0 && extra<330+43*rate);
  const outputs=[i64(amount),byte(payScript.length),payScript];
  if (change) {
    const addr=review.change_address;
    check(address(addr) && addr!==recipient && !lookup(datadir,addr));
    const info=await wallet('getaddressinfo',addr);
    check(info?.ismine===true && info.iswatchonly===false && isDeepStrictEqual(info.labels,[]));
    const script=program(info,addr);
    check(!script.equals(payScript));
    outputs.push(i64(change),byte(script.length),script);
  } else check(review.change_address==='');

  const used=new Set(),vin=[],values=[];
  let total=0;
  for (const coin of coins) {
    exact(coin,['txid','vout','amount']);
    const {txid,vout}=coin;
    check(hash(txid) && Number.isSafeInteger(vout) && vout>=0 && vout<0xffffffff);
    const outpoint=txid+':'+vout;
    check(!used.has(outpoint));
    used.add(outpoint);
    const value=sats(coin.amount);
    total+=value;
    check(value>0 && total<=limit);
    const prev=await rpc('gettxout',txid,vout,true);
    check(prev?.bestblock===tip && Number.isSafeInteger(prev.confirmations) && prev.confirmations>0 &&
      sats(prev.value)===value && /^5220[0-9a-f]{64}$/.test(prev.scriptPubKey?.hex));
    vin.push(little(txid),u32(vout),byte(0),u32(0xfffffffd));
    values.push(i64(value));
  }
  check(total===amount+fee+change);
  const txid=doubleHash([u32(2),byte(inputs),...vin,byte(change?2:1),...outputs,u32(0)]);
  check(txid===review.txid);
  const id=doubleHash([text('Qbit/review/v1'),text(name),little(tip),little(txid),u32(rate),
    i64(fee),i64(vsize),...values]);
  check(id===review.review_id && tip===await rpc('getbestblockhash'));
  return review;
}
