# Relay a pending QBIT payment after reconnecting

Use this command only on a trusted [loopback devnet](P2P-BUILD.md) with disposable test coins. It asks the local `qbitd-p2p` daemon to relay the original signed bytes of one outgoing wallet payment. It never creates a payment, unlocks a wallet, signs again or changes the fee.

## Preview and confirm

Reconnect the sending node and wait for it to finish syncing. Use Node.js 24.8 or later from the QBIT root. Set the values below to the sender's dedicated directory, RPC port, loaded wallet name and original transaction ID. The port must be the local RPC port, distinct from the P2P listener.

```sh
DATA="$HOME/qbit-leaf"
RPC_PORT=19102
WALLET=sender
TXID='<original 64-character lowercase hexadecimal transaction ID>'

node core/reannounce.mjs --datadir "$DATA" --rpcport "$RPC_PORT" "$WALLET" "$TXID"
```

The preview reports `announced=false`. Check the transaction ID, amount and fee in test satoshis, virtual size and relay peer count. If they match the intended payment, request a single relay attempt.

```sh
node core/reannounce.mjs --datadir "$DATA" --rpcport "$RPC_PORT" --confirm "$WALLET" "$TXID"
```

**Check receipt independently.** The field `announced=true` means the local node accepted the request. Look for the same transaction ID in the receiving node's mempool or active chain. If the request fails, times out or remains unconfirmed, inspect the original payment before retrying. Creating a second payment with `sendqbit` could pay the recipient twice.

## Checks and limits

- The client reads the private RPC cookie from the dedicated directory and connects only to `127.0.0.1`. Keep the cookie private. Command arguments and shell history may expose wallet names and transaction IDs. Repeated announcements may help peers associate a payment with its origin.
- The node must be on the QBIT regression chain with an active loopback peer that accepts transaction relay. The encrypted sender wallet must recognize a trusted, unconfirmed outgoing QBIT payment. The command checks conflicts, previous wallet outputs, witness key commitments, fee and exact signed bytes against the local mempool.
- Separate RPC calls check the peer, wallet and mempool before submission. A block, reorganization or eviction can change state between those calls. This command does not schedule periodic rebroadcasts.

## Reproduce the partition exercise

Run [the three-node exercise](../lab/partition.py) with a fresh report path. It checks peer receipt, confirmation, rollback and reconfirmation. The default uses three local processes. The optional second command uses [isolated Linux VM tools](../lab/README-base.md) on one host.

```sh
python3 -B lab/partition.py bin/qbitd-p2p "$HOME/qbit-partition-local.json"
python3 -B lab/partition.py bin/qbitd-p2p "$HOME/qbit-partition-vm.json" --vm-tools "$HOME/qbit-vm-tools"
```
