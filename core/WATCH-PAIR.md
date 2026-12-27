# Observe an inbound payment pair

Use [watchPair](watch-pair.mjs) on a disposable Qbit regtest miner for the [parent and child](RELAY-PAIR.md) relay exercise. The miner must be synchronized at height 101, with exactly one inbound transaction-relaying loopback peer and no unrelated mempool entries. Use a trusted local RPC client such as `node.rpc` from [startP2P](p2p-node.mjs). No wallet is required.

From a Node.js 24 experiment at the repository root, pass the expected transaction IDs in parent-first order. This example requests a 15-second passive observation.

```js
import { watchPair } from './core/watch-pair.mjs';

const result = await watchPair(node.rpc, [parentId, childId], {
  budgetMs: 15000,
  intervalMs: 250,
});
```

Use a zero budget for one immediate check or 45,000 ms for a separate observation after an explicit relay request. The helper issues read-only RPCs. It never initiates relay, signs a payment, reconnects a peer or mines a block.

## Reading the result

- `unobserved` means neither expected ID appeared during sampling. `partial` means only the parent appeared. `pending` requires both IDs and a successful [pairStatus](PAIR-STATUS.md) check. Compare the two SHA-256 `digests` of the full signed transactions with the sender's records. Incomplete observations return `digests: null`.
- `firstMs` gives the first observed mempool reply time for each ID, parent first. A missing observation is `null`. Both IDs can first appear in one poll. These measurements include RPC latency and do not establish exact arrival times, network latency, or which mechanism caused delivery.
- `budgetMs` and `intervalMs` are the requested observation window and pause between polls. The default pause is 250 ms. The observer stops early on a complete pair. Otherwise it requests a final sample at or after the deadline. The clock starts before profile checks. `elapsedMs` includes the final consistency checks and can exceed the requested window.
- `samples` counts mempool polls. `largestGapMs` measures the largest gap between consecutive poll responses, or zero for a single poll. All times are integer milliseconds from the local monotonic clock.
- `peerId` and `tip` identify the observed session. Compare both between observations. A changed peer, tip or height, an unrelated transaction, a child alone, a disappearing parent or inconsistent evidence invalidates the trial.

Separate RPCs cannot take an atomic network snapshot. Activity between polls can go undetected. A short empty window cannot establish permanent loss or rule out later rebroadcast. Run `node --test --test-isolation=none --test-reporter=spec test/watch-pair.test.mjs` for the focused tests with simulated RPCs and a controlled monotonic clock.
