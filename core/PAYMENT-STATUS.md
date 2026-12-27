# Check a payment after an interrupted submission

Use this read-only terminal command with **qbitd-review** on the same private, disconnected regtest node that prepared the payment. It does not unlock a wallet, ask for a passphrase, sign, submit, abandon, mine or automatically retry a transaction.

## Check the transaction ID

1. Follow [the review guide](PAYMENT-REVIEW.md) to start the offline daemon and create a test payment plan.
2. Before paying, keep the plan's `txid` and amounts privately. The `review_id` is a different identifier. Both strings are 64 lowercase hex characters, so a typing error or the wrong identifier can produce `unknown`.
3. If the response is lost, leave the payer wallet loaded and locked. In the example, Alice is the payer. Enter her transaction ID in the terminal below. The port defaults to 18443 when omitted. The review guide uses 18445.

```sh
TXID='replace-with-the-txid-from-review'
node core/payment-status.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 alice "$TXID"
```

Keep the output private. It includes the transaction ID, tip hash and amounts. The command assumes a trusted local host and a dedicated data directory owned by the current user with mode 0700. Use a full absolute path without symlinks. It connects only to IPv4 loopback.

## Match a reviewed payment to the explorer

After sending a disposable payment, use the original review's transaction ID, destination and amount. The example below uses Alice's locked wallet and Bob's `RECIPIENT` from the [review guide](PAYMENT-REVIEW.md). Enter the amount as whole satoshis. Here 2.5 QBIT equals 250,000,000 satoshis.

```sh
node core/payment-status.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 \
  --receipt 0 --recipient "$RECIPIENT" --amount-sats 250000000 alice "$TXID"
```

The reviewed transfer template places the external recipient at output zero. Output one, if present, is change. All three receipt options are required together. Keep an independent copy of the payment details to check the result. Treat the command line and JSON as private. Other local users or shell history may retain arguments.

The check includes input reconciliation. It requires a pending or confirmed outgoing payment and reads a fresh [native explorer index](../native/README.md#follow-a-payment-output) through a separate read-only channel to the same local daemon. It checks the tip, pool membership and sequence, signed wallet transaction, output amount, address and inclusion. The wallet lock and history are checked again before returning a result. The index has the [same size limits](../native/README.md#read-an-existing-private-node) as the explorer and reads the entire active chain on each invocation.

Look for `receipt.fragment` alongside `status`, `confirmations` and `blockHash`. To inspect it, start the explorer in a second terminal on the same trusted computer.

```sh
node native/server.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 --port 4848
```

Append the fragment starting with `#q=` to `http://127.0.0.1:4848/`. Only the transaction ID and output number belong in that link. The explorer has no wallet access. Compare the tip and height before interpreting a later observation. The receipt identifies the original output even after a spend. Its amount can differ from the address balance.

You may combine this lookup with `--previous-block "$PREVIOUS_BLOCK"` to check a former confirmation. Run change and competitor checks separately. An unknown, inactive or conflicting payment, an unsupported output or a mismatch gives a nonzero exit and no JSON. Check the ID with the plain status command before investigating further. Never resend on that basis.

To repeat the disconnected trial with new wallets, run `node lab/check-payment-receipt.mjs bin/qbitd-review`. To replay the saved reports without starting a daemon, use `node lab/verify-payment-receipt.mjs`.

## Interpret one observation

| Status | Evidence at this node | What to check |
| --- | --- | --- |
| `unknown` | No wallet entry on two reads and no matching ID in the local pool | Verify the payer wallet, node and saved ID. A rejected approval can produce this result, as can an incomplete history. |
| `pending` | The wallet transaction matches the local mempool bytes | Wait for a block. A rollback may return a confirmed payment to this state. |
| `confirmed` | Wallet bytes match a transaction in the named active block at the reported depth | Check the amount and fee against the plan. Confirmation depth can decrease. |
| `inactive` | The wallet remembers the transaction, but it is outside the active chain and local pool | Inspect the funding history and `abandoned` flag. A recorded payment can return later. |
| `conflicted` | A verified transaction spends a matching input | Check `conflictSource`. A pool competitor has zero confirmations on the original payment. A confirmed competitor gives the original a negative depth. |

**Never repeat a payment solely because of any status or error.** Every successful observation returns `retry: false`. A nonzero exit with no JSON means the command could not establish a consistent result. Verify the wallet, wait for synchronization and repeat only the status query.

The 2.5 QBIT example has `amountSats` 250,000,000, `feeSats` 2,910 and `changeSats` 4,749,997,090. Compare these with the saved review. For an unknown transaction, all three fields and the virtual size are null. For an inactive or conflicting transaction they describe the original payment. They do not measure its current effect on the balance.

## Reconcile after a restart

If the node exited before saving its pool, wait until it finishes loading the chain and mempool. Use the original, synchronized, locked payer wallet on the same node. Loading the wallet can itself restore a pending payment to the pool. The observer never loads a wallet or submits a transaction.

```sh
node core/payment-status.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 --reconcile alice "$TXID"
```

This adds a `reconciliation` object to the normal response. It is null for an unknown transaction. The following values illustrate one 2.5 QBIT payment with one input and a fee of 2,910 satoshis.

| Local status | unspentOnChain | unspentWithPool | pendingDebitSats | confirmedDebitSats |
| --- | ---: | ---: | ---: | ---: |
| Inactive after restart | 1 | 1 | 0 | 0 |
| Pending in this pool | 1 | 0 | 250,002,910 | 0 |
| Confirmed on this chain | 0 | 0 | 0 | 250,002,910 |
| Lost to a different confirmed payment | 0 | 0 | 0 | 0 |

`inputCount` counts the original payment inputs. The two unspent counts use the same inputs, first against the chain alone and then with this node's mempool applied. Unspent coins may still be unavailable to the wallet. For example, an inactive transaction can reserve its inputs, and a rollback can leave a mining reward immature.

The debit columns include the recipient amount and fee once, excluding change. They describe this transaction only. A competitor has its own transaction ID and its own debit. Do not add results across repeated snapshots. The columns do not establish the wallet's total balance or imply that funds are safe to spend.

The [input check](../wallet/payment-reconciliation.mjs) compares each funding transaction with its active block and each coin with both UTXO views. It checks the local mempool spender by outpoint, including for direct conflicts. It requires confirmed funding history. Missing parents, multiple competing spends that a single verified rival cannot explain, or changes to the observed state can prevent a result. Rerun only the read when the wallet and node have caught up.

## Check the change output

Use `--change` to follow the change from a known outgoing payment. This includes input reconciliation. You can also add `--previous-block "$PREVIOUS_BLOCK"` to check an earlier confirmation. Run `--compare` separately.

```sh
node core/payment-status.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 \
  --change alice "$TXID"
```

The original `changeSats` stays fixed. The new `changeOutput` object tracks that single output. Its two amounts are alternative views of the same money. Never add them. The example below follows a 7 QBIT payment from a 50 QBIT reward with a 2,910 satoshi fee.

| Local status | `unspentOnChainSats` | `unspentWithPoolSats` | Meaning |
| --- | ---: | ---: | --- |
| `pending` | 0 | 4,299,997,090 | The payment is in the pool, including after a rollback |
| `confirmed` | 4,299,997,090 | 4,299,997,090 | Both views show the change |
| `spent-in-pool` | 4,299,997,090 | 0 | A pending transaction consumes the confirmed change |
| `spent-in-pool` | 0 | 0 | A pending transaction consumes change from another pending transaction |
| `spent-on-chain` | 0 | 0 | The payment is confirmed and its change has left both unspent views |
| `inactive` | 0 | 0 | The payment is inactive or lost a conflict |
| `none` | 0 | 0 | The original payment had no change output |

These numbers exclude later change from a second payment. In the six-stage exercise, the second payment spends all of the first change output and creates a new one worth 4,049,994,180 satoshis. Check the second transaction ID to follow that new output.

The reader checks output index 1 against the wallet's signed payment, both UTXO views and the local pool's spending records. It infers a confirmed spend from the absence of a previously verified change output in both views. It does not identify the mined spender or establish that funds are safe to spend. Missing wallet history, inconsistent outputs or a changing chain or pool cause the check to fail without JSON. The command stays on the disconnected review profile.

## Verify a payment that spent change

If you have the ID of a later outgoing payment in the same wallet, use `--spent-by` to check whether it spent the original payment's change. This option includes `--change` and `--reconcile`. You can add `--previous-block "$PREVIOUS_BLOCK"` for the original payment. Use `--compare` separately for competing payments.

```sh
CHILD_TXID='replace-with-the-later-payment-id'
node core/payment-status.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 \
  --spent-by "$CHILD_TXID" alice "$TXID"
```

The parent must be confirmed and have a change output. The reader matches output index 1 to an input of the later payment, including its amount, script and funding block. A pending child must be the spender recorded by the local pool. A confirmed child must appear in a later active block. The command also checks any additional funding inputs. It rereads both wallet records and checks the chain, wallet and pool snapshots before returning.

The normal fields still describe the original payment. The new `changeSpend` object describes the later payment.

| Field | Meaning |
| --- | --- |
| `txid`, `status` | Verified child ID and its `pending` or `confirmed` status |
| `confirmations`, `blockHash` | Child depth and active block hash, or zero and null while pending |
| `amountSats`, `feeSats`, `changeSats` | Child payment, its fee and its own original change |
| `inputCount` | Number of verified inputs in the child |

In the disconnected exercise, the later payment consumed 4,299,997,090 satoshis of change. It paid 250,000,000 satoshis and a 2,910 satoshi fee, creating a new change output of 4,049,994,180 satoshis. A transaction with more than one input can also draw on other funds. Do not count the transfer of change between your own outputs as another payment.

This lookup requires both reviewed payments and their funding history. It cannot discover a missing transaction ID. A pending parent, a same-block spend, a wrong ID or an inconsistent snapshot produces a nonzero exit and no JSON. No payment is signed or submitted by this check.

## Compare two competing payments

Use two distinct transaction IDs from the same payer wallet when both payments spend at least one common output. Both must be outgoing payments in the supported format. You can supply them in either order. The IDs are private transaction metadata. Never use an approval ID or private key here.

```sh
OTHER_TXID='replace-with-the-other-transaction-id'
node core/payment-status.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 \
  --compare "$OTHER_TXID" alice "$TXID"
```

The command includes the regular reconciliation for `TXID`. The added `comparison` object summarizes the pair.

| Field | Meaning |
| --- | --- |
| `otherTxid`, `otherStatus` | The payment named by `--compare` and its local status |
| `sharedInputs` | Count of common funding outputs, matched by transaction ID and output index |
| `activeTxid` | The single payment currently confirmed or present in the local mempool |
| `confirmedDebitSats`, `pendingDebitSats` | Amount plus fee of the active payment, counted once in the applicable column |

For example, the fork exercise first showed a confirmed debit of 250,002,910 satoshis. After a different branch took the lead, the same query showed 350,002,910 satoshis for the other payment. Only the second debit remained active. Do not add the two observations or add the comparison to the individual reconciliation.

The command requires both wallet entries to identify each other, one active payment and one verified direct conflict. It checks both payments between the same initial and final chain, pool and wallet snapshots and rereads both wallet entries. Changes, unrelated IDs, missing history and unresolved conflicts produce an error with no JSON. This is a consistency check on a trusted local node, with no atomic snapshot guarantee. It never chooses a branch or submits a transaction.

## Check an earlier confirmation

When a lookup returns `confirmed`, keep its `blockHash` privately with the transaction ID. If the wallet later shows a different confirmation or none at all, check the original block on the same disconnected review node.

```sh
PREVIOUS_BLOCK='replace-with-the-original-confirmation-block-hash'
node core/payment-status.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 \
  --previous-block "$PREVIOUS_BLOCK" alice "$TXID"
```

Use the hash of the block that contained the payment. The node's `tip` may already be several blocks ahead. The option includes input reconciliation and cannot be combined with `--compare`. The added `previousBlock` object gives the supplied hash, its height, whether it is active and one outcome.

| Outcome | Meaning |
| --- | --- |
| `unchanged` | The saved block still confirms this payment. Its depth may have grown. |
| `reconfirmed` | A different active block now contains the same signed payment. Check the current `blockHash` even if the height stayed the same. |
| `disconnected` | The saved block has left the active chain and the payment has no current confirmation. Check `status` for a pending, inactive or conflicting payment. |

The current reconciliation already accounts for the payment. Never count the saved confirmation as a second debit or use its disappearance to trigger a retry.

The reader checks the block's transaction list and exact signed bytes twice, including the witness ID. A saved block above the new tip can still be checked if Core has kept it. Missing wallet history, unavailable blocks, unrelated payments or inconsistent observations give an error with no JSON. The command verifies inclusion on the local node. Only your saved observation can establish when you originally saw that block as active.

## Verification and limits

The [reader](../wallet/payment-status.mjs) checks the network, genesis, review capability, wallet identity, synchronization and lock. It compares two wallet records and two snapshots of the active tip, mempool sequence, transaction IDs and wallet inventory. It validates an external recipient, optional owned change, input commitments and the fee calculated from previous outputs. The [wire inspector](../wallet/payment-wire.mjs) verifies the transaction and witness IDs, size, weight, input order and output scripts against serialized bytes. Core performs signature validation.

This command supports the fixed review template with 1–73 inputs and one external recipient. A self-payment, incoming-only wallet, unverified conflict, unsupported transaction or inconsistent snapshot can fail the check. Limits include 1,000 pool entries and 73 conflict IDs per list. The wallet channel accepts the same 1–64 character simple names as the payment terminal. Browser limits and permissions are unchanged.

This is a point-in-time observation. It cannot prove which human approved a plan, distinguish a lost approval from all other causes of a missing record, protect against a compromised daemon or prevent a later reorganization. It stores no journal. The networking lab uses a separate binary. See the original lookup tests and restart exercises.
