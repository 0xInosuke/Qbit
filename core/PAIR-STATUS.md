# Observe a QBIT transaction pair

Use this read-only tool on a synchronized, trusted QBIT Core 32.1 regression node. It checks the two-transaction [parent and child fixture](RELAY-PAIR.md) without loading a wallet or requesting relay. It can run on the miner or another local observer. Limit use to an isolated private lab with disposable test coins.

## Check the local mempool

Use Node.js 24.8 or later from the repository root. Supply the node's dedicated absolute data path, local RPC port and original lowercase transaction IDs in dependency order. The client authenticates to `127.0.0.1` using the private regtest cookie. Keep it private. The IDs and block hash can appear in command history.

```sh
DATA="$HOME/qbit-hub"
PORT=19101
PARENT='<parent transaction ID>'
CHILD='<child transaction ID>'
node core/pair-status.mjs --datadir "$DATA" --rpcport "$PORT" "$PARENT" "$CHILD"
```

| State | Local observation |
| --- | --- |
| `pending` | Both signed transactions are in this mempool and the child spends a parent output. |
| `partial` | Only one ID is in this mempool. The `seen` flags are ordered parent first, child second. |
| `unobserved` | Neither ID is in this mempool. The pair may already be mined, or another node may still hold it. |

Only a missing-entry RPC response counts as absence. The tool checks both entries twice and requires a loaded mempool. An empty observation cannot establish permanent loss. Check the active chain and other nodes before deciding whether to recover anything. Repeating a payment can pay the recipient twice.

## Check a known block

Supply the hash of the candidate block containing both transactions.

```sh
BLOCK='<active block hash>'
node core/pair-status.mjs --datadir "$DATA" --rpcport "$PORT" --block "$BLOCK" "$PARENT" "$CHILD"
```

A `confirmed` result requires both transactions in that block, in parent-first order. The observer checks the active hash at that height, each transaction's block context, the current confirmation count and the chain tip across the read. If the block is stale, missing either transaction or inconsistent with the local chain, the command exits with an error. Transactions mined in separate blocks are outside this fixture.

For `pending` and `confirmed`, compare the two `digests` against an earlier trusted observation. Each digest is one SHA-256 over the complete signed binary transaction, in parent-first order. This value differs from the transaction ID and witness ID. The observer also checks both IDs and the child's public key commitment against the parent output. The local node performs consensus validation. Separate RPC reads cannot provide an atomic snapshot or guarantee future confirmations. A failed observation is inconclusive.

From a Node.js script in the project root, pass a trusted loopback RPC function such as `node.rpc` from [startP2P](p2p-node.mjs).

```js
import { pairStatus } from './core/pair-status.mjs';

const pool = await pairStatus(node.rpc, parentId, childId);
const mined = await pairStatus(node.rpc, parentId, childId, {blockHash});
```
