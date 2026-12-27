// A browser query can only select a view. The index chooses the RPC calls.
import { openReadTransport } from '../shared/rpc-transport.mjs';

const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function allowed(method, args) {
  const [first, second] = args;
  switch (method) {
    case 'getnetworkinfo':
    case 'getblockchaininfo':
    case 'getpeerinfo':
    case 'getmempoolinfo':
      return args.length === 0;
    case 'getblockhash':
      return args.length === 1 && Number.isSafeInteger(first) && first >= 0 && first <= 0x7fffffff;
    case 'getblock':
      return args.length === 2 && isHash(first) && second === 2;
    case 'help':
      return args.length === 1 && first === 'getnewqbitaddress';
    case 'getrawmempool':
      return args.length === 2 && first === false && second === true;
    case 'getrawtransaction':
      return args.length === 2 && isHash(first) && second === true;
    default:
      return false;
  }
}

function check(value) {
  if (!value) throw new Error('Local RPC validation failed');
}

export function createReader(options) {
  check(options && Object.getPrototypeOf(options) === Object.prototype && Reflect.ownKeys(options).length === 2);
  const datadir = Object.getOwnPropertyDescriptor(options, 'datadir')?.value;
  const port = Object.getOwnPropertyDescriptor(options, 'port')?.value;

  const read = openReadTransport(datadir, port);
  return async (method, ...params) => {
    check(allowed(method, params));
    return read(method, ...params);
  };
}
