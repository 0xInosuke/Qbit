// The operator selects a wallet at launch. Browser requests cannot supply a
// path, wallet name, RPC method or history window.
import { types } from 'node:util';
import { createReader } from '../native/rpc.mjs';
import { isWalletName, openReadTransport } from '../shared/rpc-transport.mjs';

const isAddress = value => typeof value === 'string' && /^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(value);
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function check(ok) {
  if (!ok) throw new Error('Wallet RPC validation failed');
}

function isOverviewRead(method, params) {
  if (method === 'getwalletinfo' || method === 'getqbitbalance') return params.length === 0;
  return method === 'listtransactions' && params.length === 4 && params[0] === '*' &&
    params[1] === 101 && Object.is(params[2], 0) && params[3] === true;
}

function openChannel(options, receive = false) {
  check(options && !types.isProxy(options) && Object.getPrototypeOf(options) === Object.prototype &&
    Reflect.ownKeys(options).length === (receive ? 4 : 3));

  // Read data properties once without calling any getters.
  const get = key => Object.getOwnPropertyDescriptor(options, key)?.value;
  const datadir = get('datadir');
  const port = get('port');
  const name = get('name');
  const address = receive ? get('address') : undefined;
  check(isWalletName(name));
  if (receive) check(isAddress(address));

  // The node and wallet have separate RPC sequences and method lists.
  const rpc = createReader({ datadir, port });
  return { rpc, read: openReadTransport(datadir, port, name), address };
}

export function createWalletReader(options) {
  const { rpc, read } = openChannel(options);

  async function wallet(method, ...params) {
    check(isOverviewRead(method, params));
    return read(method, ...params);
  }

  return { rpc, wallet };
}

// A new list request immediately revokes the last set of transaction IDs.
// Late replies must neither restore an older set nor invalidate a newer one.
export function createReceiveReader(options) {
  const { rpc, read, address } = openChannel(options, true);
  let epoch = 0;
  const known = new Set();

  function revoke() {
    epoch++;
    known.clear();
  }

  function checkRequest(method, params) {
    switch (method) {
      case 'listreceivedbyaddress':
        revoke();
        check(params.length === 4 && Object.is(params[0], 0) && params[1] === true &&
          params[2] === true && params[3] === address);
        break;
      case 'getaddressinfo':
        check(params.length === 1 && params[0] === address);
        break;
      default:
        check(method === 'gettransaction' && params.length === 3 && isHash(params[0]) &&
          known.has(params[0]) && params[1] === true && params[2] === true);
    }
  }

  function checkReply(method, params, result, generation) {
    if (method === 'getaddressinfo') {
      check(result?.address === address);
      return;
    }
    check(generation === epoch);
    if (method === 'gettransaction') {
      check(result?.txid === params[0]);
      return;
    }

    check(Array.isArray(result) && result.length === 1 && result[0]?.address === address);
    const ids = result[0].txids;
    check(Array.isArray(ids) && ids.length <= 32 && ids.every(isHash));
    for (const id of ids) known.add(id);
  }

  async function wallet(method, ...params) {
    if (isOverviewRead(method, params)) return read(method, ...params);
    checkRequest(method, params);
    const generation = epoch;
    try {
      const result = await read(method, ...params);
      checkReply(method, params, result, generation);
      return result;
    } catch (error) {
      if (generation === epoch) revoke();
      throw error;
    }
  }

  return { rpc, wallet };
}

// Only terminal recovery can compare the public descriptors with a backup.
export function createComparisonReader(options, addresses) {
  const { rpc, read } = openChannel(options);
  check(Array.isArray(addresses) && addresses.length > 0 && addresses.length <= 4096);
  const pinned = new Set(addresses);
  for (const address of pinned) check(isAddress(address));

  async function wallet(method, ...params) {
    switch (method) {
      case 'getwalletinfo':
      case 'getqbitbalance':
        check(params.length === 0);
        break;
      case 'listdescriptors':
        check(params.length === 1 && params[0] === false);
        break;
      case 'listreceivedbyaddress':
        check(params.length === 3 && Object.is(params[0], 0) && params[1] === true && params[2] === true);
        break;
      case 'getaddressinfo':
        check(params.length === 1 && pinned.has(params[0]));
        break;
      default:
        throw new Error('Comparison method refused');
    }
    return read(method, ...params);
  }

  return { rpc, wallet };
}
