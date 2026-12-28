# Review a QBIT payment before signing

Use the dedicated **qbitd-review** binary for this experiment. The wallet can show the exact inputs, recipient, amount, transaction ID, fee and change while locked. A later confirmation must match the same plan on the same active chain tip. This experiment is confined to private, disconnected regtest with disposable test QBIT.

The original `qbitd-lab` still supports its earlier estimate and send commands. It cannot accept reviewed payments. The new profile refuses the legacy `sendqbit` RPC, including its dry run. The browser has no signing control. Keep all RPC access and commands on one trusted computer.

## Start a disposable node

Use Linux x86-64 with the [lab prerequisites](README.md) and Node 24.8 or later. Run from the unpacked Linux package. Pick a new private directory, use a single writer and keep the terminal open. The example uses a different port from the other lab.

```sh
DATA="$HOME/qbit-review-lab"
mkdir -m 700 "$DATA" &&
bin/qbitd-review -regtest -datadir="$DATA" -server -noconf -nosettings \
  -networkactive=0 -listen=0 -connect=0 -dnsseed=0 -discover=0 \
  -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1 -rpcport=18445
```

Open a second terminal in the same package directory. Use distinct disposable passphrases at the hidden prompts. Never enter a real wallet passphrase, secret recovery phrase or Bitcoin address.

```sh
qbit_review_wallet() {
  node core/wallet-cli.mjs --datadir "$HOME/qbit-review-lab" --rpcport 18445 "$@"
}
qbit_review_wallet create alice
qbit_review_wallet create bob
qbit_review_wallet new alice Reward
qbit_review_wallet new bob Payment
```

Copy the two full public addresses into the following variables. Keep private backups in a fresh owner-only directory. If using managed receiving requests, follow the [complete backup procedure](../wallet/README.md#back-up-and-recover-requests) for the shared reservation directory as well.

```sh
MINER='replace-with-the-address-from-alice'
RECIPIENT='replace-with-the-address-from-bob'
SAFE="$HOME/qbit-review-backups"
mkdir -m 700 "$SAFE"
qbit_review_wallet backup alice "$SAFE/alice-initial.dat"
qbit_review_wallet backup bob "$SAFE/bob-initial.dat"
qbit_review_wallet mine alice "$MINER" 101
qbit_review_wallet review alice "$RECIPIENT" 2.5 2
```

## Read the plan

The last command should show `sent` equal to `false`. It does not prompt for a passphrase, sign, reserve an address or hold funds. At height 101 in the example Alice has one mature 50 QBIT reward. Verify the **entire recipient address** independently and check every value before copying the review ID.

| Field | Expected in the example |
| --- | --- |
| `recipient` and `amount` | Bob's address and 2.5 test QBIT |
| `coins` | One specific transaction ID, output index and 50 QBIT amount |
| `fee_rate`, `vsize` and `fee` | 2 sat/vB, 1,455 vB and 0.00002910 QBIT |
| `change_address` and `change` | A fresh Alice address and 47.49997090 QBIT |
| `tip` | The current active block hash |
| `txid` | The non-witness ID the signed transaction must retain |
| `review_id` | The identifier for this wallet, plan, fee rate and tip |

A payment without change has an empty change address. If the remainder after paying for an extra output would be below the dust threshold, it can become part of the fee. Review the **absolute fee** too. Keep payment details private, including prospective change addresses, transaction history and identifiers.

To cancel, stop here. Discard the ID. Cancellation consumes no key. The ID is deterministic and remains valid while the checked state matches. It is neither a password nor a revocable authorization.

## Confirm once

Only after checking the displayed plan, paste its full lowercase `review_id` into the variable below. A separate confirmation and the wallet passphrase are required. Do not automate the transfer of an ID from review into pay.

```sh
REVIEW='replace-with-the-64-hex-characters-from-review'
qbit_review_wallet pay alice "$RECIPIENT" 2.5 2 "$REVIEW" --confirm
```

On success verify `sent` is `true` and the ID and amounts match. The transaction is in the local mempool. Save a new backup and mine a test confirmation.

```sh
qbit_review_wallet backup alice "$SAFE/alice-after-payment.dat"
qbit_review_wallet mine bob "$RECIPIENT" 1
qbit_review_wallet balance bob
```

Bob should show 2.5 spendable QBIT. The mining reward is immature. Stop the daemon with Ctrl+C and wait for shutdown.

- **Plan changed or unavailable** — Check the wallet, its reservation history and the current tip. A new block, even a competing block at the same height, requires a fresh review. A conflicting spend or new change address can also invalidate the old plan.
- **No remaining change slot** — Use `new` to generate a receiving address and trigger a new batch, back up the wallet again, then review. Payments needing no change can still be reviewed. Never share an unreserved preview address.
- **Interrupted or uncertain result** — Check the exact reviewed transaction ID in the wallet history and mempool before deciding what to do. Verify the wallet is locked. A transaction can be saved despite a lost response or failed submission. Never repeat a payment solely because the terminal reported an error.

## Implementation and limits

The terminal validates the reported prevouts against the current chain, reconstructs the transaction ID and independently computes the review ID. The review ID uses Core's double-SHA256 serialization of the string `Qbit/review/v1`, wallet name, active tip, non-witness transaction ID, signed 32-bit fee rate, signed 64-bit fee in satoshis, signed 64-bit vsize and each ordered input amount in satoshis as a signed 64-bit integer. Scripts, ordered outpoints and output values are bound by the transaction ID. The ID is a consistency check. It cannot authenticate a compromised terminal, operating system or node.

The client repeats its checks after passphrase entry and before unlocking. Under the wallet lock the [review profile](qbit-review-32.1.patch) recomputes the proposed transaction before signing. It checks the inputs and active tip before and after signing, verifies the signed size, fee and ID, then reserves change and uses Core's existing wallet submission path. The wallet lock does not lock the chain or mempool. A change after the final check can still affect mining or acceptance. The transaction cannot silently substitute a different plan. A simultaneous rollback to identical state is outside this protection.

The terminal assumes the default lab dust policy and standard QBIT scripts. It refuses replies outside that model. There is no wall-clock expiry, durable payment journal or automatic retry. The review flow is separate from the existing networked P2P experiments. See the acceptance evidence.

## Build and reproduce

Start with the [Core build dependencies](README.md) and the pinned Bitcoin Core 32.1 source tarball. The Linux package already includes the binaries. Use an unused output directory when building from source.

```sh
bash core/build-review.sh ../review-build upstream/bitcoin-32.1.tar.gz
```

The two live checks below use the packaged binaries. The first also launches the original offline node separately to check compatibility. The last command replays archived records without launching a daemon.

```sh
node lab/check-payment-review.mjs bin/qbitd-review bin/qbitd-lab
node lab/check-payment-boundaries.mjs bin/qbitd-review
node core/test-core.mjs bin/qbitd-review
node lab/verify-payment.mjs
```
