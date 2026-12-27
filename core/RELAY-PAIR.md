# Re-announce a parent and child on the private devnet

Use this helper after reconnecting a trusted [loopback lab node](P2P-BUILD.md) that already holds both signed transactions. It does not load a wallet, access private keys, sign, modify fees, or create replacements. A sender or an intermediate node can request relay. Use disposable test coins only.

## Command line

Set `DATA` to the absolute private node directory and `PORT` to its local RPC port. Set `PARENT` and `CHILD` to the two original transaction IDs. Verify the preview before running the second command.

```sh
node core/pair-cli.mjs --datadir "$DATA" --rpcport "$PORT" relay "$PARENT" "$CHILD"
node core/pair-cli.mjs --datadir "$DATA" --rpcport "$PORT" --confirm relay "$PARENT" "$CHILD"
```

Keep the data directory and RPC cookie private. Shell history may retain transaction identifiers. If the child is missing from the pool, this command refuses the request. The [wallet recovery procedure](RECOVER-PAIR.md) applies only to the offline lab when both wallet records are available locally.

## JavaScript API

In a Node.js 24 lab script, use the local RPC function from [startP2P](p2p-node.mjs) and the original lowercase transaction IDs. The parent comes first. Review both IDs, the output index spent by the child, the two base fees in satoshis and the number of transaction relay peers.

```js
import { relayPair } from './core/relay-pair.mjs';

const preview = await relayPair(node.rpc, parentId, childId);
console.log(preview);
```

The preview reads the node and returns `announced: false`. After reviewing the pair, explicitly request one attempt.

```js
const result = await relayPair(node.rpc, parentId, childId, {confirm: true});
```

A successful call means Core acknowledged both local requests. Check the same IDs and witness hashes in the receiving node's mempool or active chain. A peer's policy, fee filter or connectivity may prevent delivery. Repeating an announcement can reveal timing and origin to peers.

## Scope and failure handling

The helper requires the synchronized Qbit Core 32.1 regression profile and at least one negotiated loopback peer accepting transaction relay. The local mempool must contain exactly this dependency graph for the selected transactions. Unrelated transactions may coexist.

- The version 2 parent spends one confirmed native output and creates two native outputs. The child spends exactly one of those outputs and creates a single native output. Neither transaction may have any additional unconfirmed ancestors or descendants.
- Each input must have the default ML-DSA-65 witness layout and a public key matching the previous output commitment. The helper checks the serialized bytes, transaction and witness IDs, weights, dependency metadata and fees. Core performs consensus and signature validation.
- Separate RPCs inspect the pair and call `sendrawtransaction` first for the parent, then the child. This is not atomic package submission. Checks repeat before each submission. A block, eviction or disconnection may interrupt the sequence after the parent request. Inspect both nodes before retrying and avoid creating duplicate payments.

Run `node --test --test-isolation=none --test-reporter=spec test/relay-pair.test.mjs` from the source root for isolated guard checks with temporary keys and simulated RPC responses.
