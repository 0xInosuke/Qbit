# Recover an unsaved payment pair

Use this lab procedure only on a trusted, disconnected `qbitd-lab` 32.1 regtest with disposable data. The separate P2P build is excluded. Stop other wallet operations and mining during recovery. Both local encrypted wallets must be loaded and locked. Never supply private keys, passphrases or raw transactions.

In the crash fixture, a sender wallet pays an ephemeral ML-DSA-65 key. That key spends the unconfirmed output in a second payment to a receiver wallet. Loading the sender first restored the parent, then loading the receiver restored the child. With the reverse load order the receiver initially lacked the parent input. Immediately after the sender loaded, the pool contained only the parent. This observation does not establish what a later automatic retry would do.

## Preview and confirm

Use the exact original transaction IDs in parent, child order. In a private shell set `DATA` to the absolute local lab directory, `PORT` to its loopback RPC port and `PARENT` and `CHILD` to the two IDs. Replace `sender` and `receiver` with the actual wallet names. Run from the source root.

```sh
node core/pair-cli.mjs --datadir "$DATA" --rpcport "$PORT" recover sender receiver "$PARENT" "$CHILD"
```

Review the IDs, parent output index, recipient amount and both fees in satoshis. If the child is already present, no submission is needed. Otherwise, to request local admission of the exact recorded child, run

```sh
node core/pair-cli.mjs --datadir "$DATA" --rpcport "$PORT" --confirm recover sender receiver "$PARENT" "$CHILD"
```

The equivalent API is `recoverPair(rpc, senderName, receiverName, parentId, childId, {confirm:true})` from `core/recover-pair.mjs`. Omit the options for preview. The trusted RPC adapter must support named wallet calls through `rpc.wallet(name)`.

- The sender's outgoing payment must already be in the pool. It spends one confirmed wallet input and has two QBIT outputs including change. The child must spend the payment output and credit one receiver-owned output. Other descendants, conflicts, replacements and confirmed records are refused.
- The preview checks the recorded IDs and bytes, ownership, unspent input and fees. For a missing child, the daemon checks admission with `testmempoolaccept`. Explicit confirmation repeats the checks, asks Core to accept the saved child locally and checks the resulting pair. It never signs a replacement or submits the parent.
- `submitted` is true after verified local admission. `alreadyPresent` is true when the complete pair was observed without submitting. A repeated request on the intact pair makes no new submission. The RPC sequence is not atomic. If a call fails, inspect the wallet and pool again before retrying. Network delivery and block confirmation are separate operations.

## Reproduce

Run `node core/check-pair-crash.mjs bin/qbitd-lab` on Linux with Node 24. Add `--cli` to repeat the operation through the command-line client. Both modes check API refusal cases. Only the direct API tracks the number of submissions through the instrumented RPC connection. The CLI check compares previews, submission responses, repeated requests and local pool states. The test creates temporary wallets, interrupts its own daemon with SIGKILL three times and removes the data after shutdown. It checks both load orders, rejection cases, duplicate suppression, parent-before-child confirmation and a single final credit. The ledger checkpoints are flushed. The exercise covers daemon failure before mempool persistence. Power loss and lost wallet records remain untested.
