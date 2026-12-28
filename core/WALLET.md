# QBIT native wallet lab

This private experiment adds an ML-DSA-65 wallet to the QBIT fork of Bitcoin Core 32.1. The node creates keys, recognizes payments, selects confirmed outputs, computes fees, signs and submits transactions. The terminal client talks to the node over loopback. It never receives a private key.

**Disposable test coins only.** Use a new data directory, a unique test passphrase and the matching QBIT binaries. Never use a Bitcoin wallet, recovery phrase, live node or BTC address. There is no allocation, exchange or public network.

For a payment tied to the exact reviewed inputs, fee, change and block hash, use the [disconnected review profile](PAYMENT-REVIEW.md). The browser stays read-only.

## Try it without keeping a wallet

From the unpacked Linux x86-64 archive, use Node.js 24.8 or later with native ML-DSA-65 support, OpenSSL 3.5 and SQLite 3. On other platforms follow the [source build instructions](README.md). The binaries were tested on Debian 13. The macOS build has not been verified.

```sh
node core/check-wallet-cli.mjs bin/qbitd-lab
```

This command uses a temporary directory, creates two encrypted wallets, mines local blocks, previews and confirms a payment, restores the sender from an earlier backup and spends the recovered change. It checks the transaction input against the original payment. All temporary keys are discarded when the test exits.

For a new payment, see [saved receiving requests](../wallet/README.md#save-a-receiving-request). The `request` command reserves a destination and makes a new encrypted wallet backup before returning the address. The `requests` command verifies existing entries with the wallet locked. Keep the complete private `qbit-requests` directory alongside your current recovery materials. A backup of the wallet file alone cannot reconstruct all outstanding reservations.

## Keep a local test wallet

Run the following from the project root in a terminal. After a source build, replace `bin/qbitd-lab` with `../qbit-build/bin/qbitd-lab`. Leave this terminal open while using the wallet. Stop the node with Ctrl+C and wait for shutdown to finish before copying any data directory.

```sh
DATA="$HOME/qbit-wallet-lab"
mkdir -p -m 700 "$DATA"
bin/qbitd-lab -regtest -datadir="$DATA" -server -noconf -nosettings \
  -networkactive=0 -listen=0 -connect=0 -dnsseed=0 -discover=0 \
  -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1 -rpcport=18443
```

Open a second terminal at the project root. Use the following shell function to avoid retyping the client options.

```sh
qbit_wallet_lab() {
  node core/wallet-cli.mjs --datadir "$HOME/qbit-wallet-lab" "$@"
}
qbit_wallet_lab create alice
qbit_wallet_lab new alice Mining
qbit_wallet_lab create bob
qbit_wallet_lab new bob Payment
```

Use different test passphrases for the two wallets. Enter each passphrase at the hidden prompt. Keep it out of command arguments, environment variables, logs and chat. The client reads the RPC cookie from the data directory. The client requests a 30-second unlock for key operations and immediately requests a relock afterward. Under automation it accepts one line from standard input.

Copy the two complete public `qbcrt1z` addresses from the previous responses into these variables. Initial backups must use fresh filenames. Keep backups separate from the live database.

```sh
ALICE='replace-with-the-first-address'
BOB='replace-with-the-second-address'
qbit_wallet_lab backup alice "$HOME/qbit-alice-initial.dat"
qbit_wallet_lab backup bob "$HOME/qbit-bob-initial.dat"
qbit_wallet_lab mine alice "$ALICE" 101
qbit_wallet_lab balance alice
qbit_wallet_lab preview alice "$BOB" 12.5 2
```

On a fresh chain Alice has 50 spendable test QBIT at height 101. Core's wallet waits for 101 confirmations on a coinbase. Consensus permits its inclusion in a spending block at a height difference of 100. The remaining rewards are immature. The preview uses 2 satoshis per virtual byte. With one input and two outputs the fee is 2,910 satoshis. Preview performs signing in memory, leaves the mempool empty and consumes no change address.

Inspect the destination, fee and change before confirming. Sending builds a new transaction from the current wallet state. The preview does not reserve inputs or guarantee an identical transaction ID.

```sh
qbit_wallet_lab send alice "$BOB" 12.5 2 --confirm
qbit_wallet_lab mine bob "$BOB" 1
qbit_wallet_lab balance bob
qbit_wallet_lab backup alice "$HOME/qbit-alice-after-payment.dat"
```

Bob should now have 12.5 spendable test QBIT plus an immature block reward. Each additional block can mature another reward. A failed or interrupted send may already be recorded. Inspect the wallet history and mempool before retrying. On restart, use `qbit_wallet_lab load alice` and `qbit_wallet_lab load bob` if the wallets are unloaded. To recover into a new wallet name, stop using the original, restart the node without loading it, and run `qbit_wallet_lab restore recovered "$HOME/qbit-alice-after-payment.dat"`.

## What is backed up

For wallets with saved requests, use the [complete backup and recovery guide](../wallet/README.md#back-up-and-recover-requests). A standalone wallet file omits the local reservation directory. The `backup-set` command captures both while the wallet is locked. Keep a trusted copy of the returned fingerprint separately. When the original is available, [compare the backup with the locked wallet](../wallet/README.md#compare-with-the-current-wallet). A matching reservation directory alone cannot detect spending that generates change or an ordinary address that causes a refill.

- [Native key generation and signing](qbit_keys.h) use OpenSSL's ML-DSA-65 provider. Each independent 32-byte seed is held in Core's secure allocator during use. [The wallet](qbit_wallet.cpp) encrypts the seeds with Core's wallet master key. The program commitment is checked after decryption. The SQLite file also contains public descriptors, labels and history. Wallet encryption does not hide these records.
- The wallet writes encrypted keys, raw descriptors and a mandatory format flag in one database transaction. It generates 16 keys per batch and shares this pool between receipts and change. The lab has a local limit of 10,000 slots. The `reserve` field shows how many pre-generated slots remain at the cursor.
- **Keep a fresh backup after new addresses and payments.** A backup contains only the keys generated by the time it was made. Future batches cannot be recovered from it. This wallet has no mnemonic recovery. A restored wallet skips addresses it can identify as used on the chain. An older wallet may reissue addresses which have never been paid. The current terminal client checks saved reservations before requesting an address or selecting change. Raw Core calls, unmanaged addresses, and copies missing the current reservation history do not have this protection. Avoid running two spenders from the same backup.
- The receiver can inspect balances while locked. The passphrase is required for new addresses and spending. The `locked` amount counts frozen or excluded outputs. The `wallet_locked` boolean describes access to signing keys.

## Native RPC interface

| Method | Operation |
| --- | --- |
| `getnewqbitaddress [label]` | Issue an address from an unlocked, encrypted blank descriptor wallet. |
| `getqbitbalance` | Report confirmed spendable, immature, mempool and frozen amounts in test coins, plus reserve and signing lock state. |
| `sendqbit address amount fee_rate [dry_run]` | Spend confirmed QBIT inputs to a single QBIT destination. Use an exact decimal coin amount and a positive integer fee rate in sat/vB. Pass `true` to preview. |

The Bitcoin Core wallet tracks native scripts through inactive public descriptors. Standard `getbalances`, `listunspent`, `lockunspent`, `walletpassphrasechange`, `exportwatchonlywallet`, `backupwallet` and `restorewallet` are exercised by the integration checks. The custom spend path selects larger confirmed inputs first and uses SIGHASH_DEFAULT. A remainder too small for a standard output becomes part of the fee. Standard `sendtoaddress`, descriptor-only recovery, PSBT signing, hardware devices, multisignature, seed phrases and a graphical wallet are outside this preview.

## Verification

```sh
node core/check-wallet.mjs bin/qbitd-lab
node core/check-wallet-cli.mjs bin/qbitd-lab
node core/check-wallet-storage.mjs bin/qbitd-lab
```

The storage check uses Node's built-in SQLite module on disposable backup copies. A version-dependent experimental API warning is expected. See native payments, CLI and recovery and key storage. No independent security audit or cross-machine wallet recovery has been completed.
