# Taproot reconnect control

Run this local test with Node 24 and a trusted build of the restricted Qbit 32.1 P2P daemon.

```sh
node core/check-taproot-reconnect.mjs /absolute/path/to/qbitd-p2p
```

The test creates fresh temporary regtest directories for three loopback processes. Use only disposable test coins. A signs an ordinary Taproot parent and child at 2 sat/vB. C receives the pair through wallet-free miner B. The test flushes the height-101 chainstate, isolates both leaves and kills B with SIGKILL without saving its pending transactions. It checks for an empty pool after restart and repeats the crash for a second trial.

C reconnects alone in the first trial and A alone in the second. Each trial samples B for at least 15 seconds on a monotonic clock, checking the connection and tip. If the pair is incomplete, the connected source explicitly submits its own retained bytes again in parent-first order. The test requires both original transactions on B before continuing. No transaction is injected into B over RPC.

B then mines block 102. All nodes must agree on transaction order, signed bytes and the UTXO hash. C must show a single confirmed receipt of seven test coins. Success prints JSON after clean shutdown. Signed bytes, private keys and credentials are omitted.

The timestamps describe polling observations. A transaction absent in this short window may arrive later. Explicit relay reveals transaction interest to a peer. This control uses the same patched daemon as the Qbit experiment. It does not test an independent upstream Bitcoin build, separate machines or a power failure.
