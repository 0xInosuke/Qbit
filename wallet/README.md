# Qbit Wallet · private regtest viewer

Inspect a locked, encrypted Qbit Core wallet without unlocking it or passing a wallet password to the browser. This development build accepts disposable test data only. Keep the node, the reader and the browser on one trusted single-user computer. There is no public endpoint.

For a payment tied to the exact reviewed inputs, fee, change and block hash, use the [disconnected review profile](../core/PAYMENT-REVIEW.md). The browser stays read-only.

## See a payment confirm

Use the extracted Linux x86-64 package on Debian 13 with OpenSSL 3.5, SQLite 3 and Node.js 24.8 or later. Run this command in the extracted `Qbit` directory in your own terminal.

```sh
node wallet/demo.mjs --binary bin/qbitd-lab
```

Open the private link printed in that terminal on the same machine. Keep it private. The demo creates two disposable encrypted wallets on a fresh disconnected node. The receiver starts with 7 spendable test QBIT and a pending 2.5. The **Saved request** panel follows only the 2.5 payment. Its reservation and backup exist only in the disposable lab. The controller mines **one block after 30 seconds**. The wallet then shows 9.5 spendable QBIT, two confirmed receipts and zero pending. Use `--seconds 60` for more time to inspect the pending receipt. Valid intervals range from 3 through 3,600 whole seconds.

The page refreshes every three seconds when visible. Expand a receipt to inspect the transaction ID, address, output index and confirmations. Select **Pending** or **Confirmed** to filter. **Hide amounts** masks money values, leaving identifiers visible. Press Ctrl+C in the terminal to stop the session and remove the temporary data. A forced kill can prevent cleanup. The timer is confined to this demo and leaves the consensus target unchanged.

For a source build, follow the [offline build instructions](../native/README.md#build-from-source), then point `--binary` at `../qbit-build/bin/qbitd-lab`. Use the standard Node launch configuration without network debugging or environment proxy mode. No npm packages are needed.

## Monitor an existing test wallet

Use the [terminal wallet guide](../core/WALLET.md#keep-a-local-test-wallet) to prepare an isolated node, load the encrypted wallet and keep its signing keys locked. Confirm that the RPC port belongs to that daemon. Use the absolute, private data directory without symlinks and run as the same OS user. The following example selects the receiver named `bob`.

```sh
node wallet/server.mjs --datadir "$HOME/qbit-wallet-lab" --rpcport 18443 --wallet bob
```

The same reader supports a [dedicated P2P lab node](../core/P2P-BUILD.md) with exclusively loopback peer sockets. Use a simple wallet name of 1–48 ASCII letters, digits, underscores or hyphens. Both modes select an available HTTP port on 127.0.0.1 by default. An explicit `--port` must differ from the RPC port. Never forward either port. Stopping the standalone reader leaves the existing node and wallet alone.

The terminal link includes a random per-launch access token. Anyone with that link and access to the loopback listener can see recent activity until you stop the reader. Avoid shared terminals, history synchronization, clipboard sharing and screen recordings. The page removes the fragment from the address bar, holds the token in memory and sends it in the authorization header to the same origin. Open the terminal link again after a full reload. Stop and restart the reader to invalidate the link. Never share the RPC cookie or point this software at Bitcoin data.

## Save a receiving request

Start a disconnected node with the [local setup](../core/WALLET.md#keep-a-local-test-wallet). Load the encrypted test wallet named `bob`. This release requires Linux with procfs and a local filesystem supporting hard links and directory sync. Use an absolute, private, owner-only data directory (mode 0700), one trusted account and one writer. Avoid sharing a wallet or a reservation directory across running instances. Stop other issuing and spending sessions first.

Run the following in a private terminal. Pick a new filename for each wallet backup. The destination folder must already exist, belong to you and have no group or other write access. The example uses a separate folder under your home directory.

```sh
DATA="$HOME/qbit-wallet-lab"
SAFE="$HOME/qbit-lab-backups"
mkdir -m 700 -p "$SAFE"
node core/wallet-cli.mjs --datadir "$DATA" request bob 2.5 "$SAFE/bob-01.dat"
node core/wallet-cli.mjs --datadir "$DATA" requests bob
```

Enter the disposable passphrase at the hidden prompt for `request`. Only the terminal writer unlocks the wallet. The amount is positive decimal QBIT with up to eight fractional digits. Each successful request returns a fresh public address, an exact amount in satoshis and a random local ID. Two equal amounts can have different destinations. The locked listing includes unpaid requests. No request identifier, label or backup path is sent to the browser.

Before sharing any destination, check the backup and preserve the matching address book as described below. Replace the example value with the full issued address. You can reopen the same request after restarting without entering the amount again.

```sh
ADDRESS='paste-the-full-qbcrt1z-address-here'
node wallet/server.mjs --datadir "$DATA" --rpcport 18443 --wallet bob --request "$ADDRESS"
```

Verify the full address, amount and initial **Waiting** status. **Copy address** places only the public address on the system clipboard. Keep the terminal link private. A recognized address alone cannot establish that a backup will restore or that you can spend. Do not share an address from an interrupted command.

## Back up and recover requests

### Capture the wallet and the shared reservation directory

Continue from the example above with the node running and Bob locked. Keep one writer and pause all address, payment and reservation changes. Use an existing owner-only parent directory (0700) outside the data directory. Supply absolute paths without symlinks. Choose a fresh directory name each time.

```sh
SET="$SAFE/bob-01.qbitset"
node core/wallet-cli.mjs --datadir "$DATA" backup-set bob "$SET"
```

Save the returned **fingerprint** independently in a trusted private record with the wallet name, date and counts. Do not derive it from the copy being checked. The command saves one encrypted `wallet.dat`, the complete `qbit-requests` directory for **all** wallets at this location, then a `manifest.json` binding the database digest, reservations and Bob's requests. The fingerprint is the SHA-256 digest of the manifest. Keep the complete set private. Wallet labels, the manifest and the reservation files can reveal destinations and amounts in plaintext. Never publish them.

Capture a new set for each wallet with saved requests after changes to the shared book. Refresh backups after key generation and spending, including change. A wallet with no saved requests still uses the [standalone wallet backup](../core/WALLET.md#what-is-backed-up). There is no mnemonic recovery. Limits include 4,096 reservations, 64 MiB per wallet backup, 1 MiB per manifest and 1 MiB per CLI RPC reply.

If issuance stops between reserving an address and writing a wallet backup, withhold the address. Inspect `requests bob` on the locked wallet. If the reservation is complete, capture and check a fresh set for the same request. Never delete reservations to force a retry. Preserve incomplete directories and use a new name. Stop issuance if records disagree.

### Compare with the current wallet

Use the packaged Linux x86-64 `qbitd-lab` with its recorded hash. Keep Bob loaded and locked on the original disconnected regtest node. Pause other writers. Confirm that the RPC port belongs to this node. Use the default Linux /tmp or a private 0700 temporary directory outside the inputs. Enter the separately saved 64-character lowercase fingerprint.

```sh
PIN='paste-the-separately-saved-64-hex-fingerprint'
node wallet/rehearse.mjs --binary bin/qbitd-lab --set "$SET" \
  --fingerprint "$PIN" --current "$DATA" --wallet bob --rpcport 18443
```

Expect `result` equal to `pass`, both `currentCompared` and `walletCompared` equal to `true`, and the correct counts. The tool restores a copy on a separate disposable node at genesis and removes that copy after shutdown. It never unlocks, signs or asks for a password. The current wallet is read over authenticated IPv4 loopback. Both nodes must have networking disabled and no peers.

The comparison checks the saved requests, all public Qbit programs from `listdescriptors false` and the effective number of unused slots reported by `getqbitbalance`. It reads the current wallet before and after rehearsal. Spending with change can advance the cursor without changing any requests. A new batch of 16 keys can leave exactly the same number of unused slots as an earlier backup. Checking both the inventory and remaining count detects these two cases.

On **Wallet key pool mismatch**, keep both copies, check which wallet you selected and capture a fresh set from the trusted current wallet. Never drop the comparison flags to force a failed check to pass. No descriptor inventory or inventory digest is printed. The terminal accepts wallet names starting with an ASCII letter or digit followed by up to 47 letters, digits, underscores or hyphens for this comparison.

### Rehearse without a running original

When only files are available, omit **both** `--wallet` and `--rpcport`. With `--current "$DATA"` alone the command compares only the reservation directory against the set. With no original directory, omit `--current` too. Both file-only modes avoid all contact with the original node. The output omits `walletCompared`. These modes cannot establish wallet freshness.

Use the latest independently recorded complete set. No comparison can identify a rollback of the original and its backup together. The public program inventory and remaining count cannot prove internal key order, passphrase validity, private key usability, transaction history or a current balance. Protect the fingerprint separately and keep a single trusted writer. Direct Core calls bypass the book.

### Stage a separate copy

Use a new empty private directory outside both inputs. Staging repeats the entire rehearsal before copying the wallet and reservation directory. It never activates a wallet or replaces an existing directory's contents.

```sh
FRESH="$HOME/qbit-new-lab"
mkdir -m 700 "$FRESH" &&
node wallet/stage-restore.mjs --binary bin/qbitd-lab --set "$SET" \
  --fingerprint "$PIN" --current "$DATA" --wallet bob --rpcport 18443 --into "$FRESH"
```

The comparison options have the same meaning as in rehearsal. With the original wallet selected, staging checks it again after copying. Proceed only on successful exit with `result` equal to `staged` and the expected comparison flags. A forced kill, filesystem error or failed final check may leave private files in the target. Preserve them for inspection and retry in a new empty directory. Never merge copies by overwriting files.

For a clean lab restore, stop the original node, wait for shutdown and follow the [disconnected startup instructions](../core/WALLET.md#keep-a-local-test-wallet) using the staged directory as the data directory. Then run these commands from the terminal where `FRESH` is set.

```sh
node core/wallet-cli.mjs --datadir "$FRESH" restore recovered "$FRESH/wallet.dat"
node core/wallet-cli.mjs --datadir "$FRESH" requests recovered
```

Compare the requests with the independent record. Keep only one active copy. A clean chain has no prior payments. The wallet backup does not include the ledger. Wait for the intended private chain and wallet to synchronize before interpreting balances.

## Track one receiving address

For a legacy address, `--receive "$ADDRESS" --amount 2.5` still works in place of `--request "$ADDRESS"`. This manual mode does not create a reservation. A manual amount cannot override a saved amount. Use a fresh, backed-up receiving address for every new request. The reader checks both the wallet and local record when refreshing a saved request. Lost access or a changed label removes the address and disables copying.

| Status | How to read it |
| --- | --- |
| Waiting | No matching receipt has been reported. Check synchronization before taking action. |
| Pending | One exact payment is in the local transaction pool. |
| Confirmed | One exact payment is in the active chain. A reorganization can reverse that confirmation. |
| Review | Check individual outputs for multiple payments, a different amount, wallet-originated activity or an inactive transaction. Copying is disabled. |

This reader examines the address history reported by Core, including receipts already spent. A request does not identify a payer or apply a start-time filter. A payment to a reused address can appear immediately. A missing or delayed receipt is never sufficient reason to pay twice. Close the reader to change requests. Keep the details of any manual request separately.

The optional reader permits three extra wallet calls. It pins `getaddressinfo` and `listreceivedbyaddress` to the selected address and restricts verbose `gettransaction` to IDs returned by that address query. Up to 32 reported transaction entries and 32 matching outputs are supported. The reader checks the exact output script and value, block or pool membership, wallet balances and chain state before displaying results. Inconsistent or oversized replies stop verification. A failed refresh removes the receiving details and disables copying until a fresh read succeeds. The browser cannot issue an address, back up the wallet, unlock it or spend.

## Interpret the numbers

| Field | Meaning |
| --- | --- |
| Spendable | Mature confirmed Qbit outputs available to the wallet. Spending still requires authorization. |
| Pending | Unspent outputs from the local mempool. Includes unconfirmed change. |
| Immature | Mining rewards that Core's wallet still considers immature. |
| Frozen | Outputs locked individually or excluded by the wallet's address reuse policy. |
| Signing keys | Current encryption lock status. Stale or unavailable data gives **Unknown**. |
| Recent receipts | Up to 50 active Qbit receive outputs among Core's most recent 101 activity rows, newest first. Multiple outputs of the same transaction are separate receipts. |

The receipt list excludes mining rewards, outgoing entries, inactive transactions and ordinary Bitcoin-style outputs. Payments to yourself can appear as receipts. The balance comes directly from the wallet. Never infer it by adding visible rows. A reorganization can move a confirmed receipt back to pending. An absent receipt is insufficient evidence to pay again.

The browser can only retrieve the UI and a fixed snapshot. The default wallet RPC reader permits `getwalletinfo`, `getqbitbalance` and the fixed `listtransactions("*",101,0,true)` call. Node reads use the [restricted transport](../native/rpc.mjs). The reader checks the node and wallet tips, current block hashes, pool membership, sequence and inventory. It rejects a scanning wallet or an observation that changes during the read. A transient failure retains the last successful timestamp and marks the view stale. A first read without data returns HTTP 503. RPC timeouts are 30 seconds per request, reply limits are 2 MiB for wallet reads and 16 MiB for node reads, and the local pool limit is 1,000 transactions.

### Which request was paid?

Read the address and status in **Saved request**. The balance, recent receipts and rollback warning describe the whole wallet. A second request for the same amount can still be **Waiting** when a receipt appears below it. Match the destination and the transaction output before treating a request as paid.

After restoring a wallet, start a new viewer for each request. The [private receiving exercise](../core/P2P-BUILD.md#check-the-receiving-page-through-a-branch-switch) checks that the new sessions reject the previous links' credentials. Keep the links private.

### Why is a paid amount larger than my balance?

**Confirmed** describes the payment to the requested address. **Spendable** describes the coins still available now. In the [restored wallet exercise](../core/P2P-BUILD.md#spend-a-recovered-receipt), C spends its only 7 QBIT output to send 2.5 QBIT. While the payment is pending, the wallet shows zero spendable and 4.49997090 pending. Once mined, that change is spendable. The 0.00002910 difference is the fee. The original 7 QBIT receipt stays confirmed throughout.

### What if the return payment loses its confirmation?

Check each payment by transaction ID and output number. In the [private fork exercise](../core/P2P-BUILD.md#replace-the-block-confirming-a-return-payment), C's original 7 QBIT receipt stays in block 102. Only the later payment back to A loses its confirmation. While that payment is in the local pool, A sees 2.5 QBIT pending and C sees 4.49997090 pending change. C cannot count its original 7 QBIT as available again. Both pending balances clear when the same transaction confirms in block 105.

This exercise tracks a return that stays valid on both branches. A conflicting transaction on the winning branch can produce a different result. Check the active chain and pool before acting on a missing confirmation.

### What does the wallet know after a node crash?

An empty transaction pool before wallet load does not establish that a payment failed. The [private restart exercise](../core/P2P-BUILD.md#restart-the-returning-wallet-after-rollback) reloads the wallet that signed the return. The wallet still holds the signed payment even though the node did not save its pool. Loading the locked wallet locally restores the pending payment and reserves its input.

The local view can lag the network. In one trial the miner already confirmed the payment while the sender was down. The sender still saw pending change at height 104 until it learned block 105. Check the original transaction ID on a synchronized node before deciding whether to act. This recovery relies on the surviving wallet data. A backup from before the return was signed cannot be assumed to contain that payment.

### When the connection drops

A **Stale** label means the balance and height are historical. The page hides receipt rows, expanded details, requests and confirmation badges. It disables receipt filters and displays **Unknown** for signing keys. An expired first response cannot establish a previous confirmation. If a receipt seen live as confirmed returns to pending, the warning appears on the next live read. Wait for **Live** and check the transaction before acting.

The [restart exercise](../core/P2P-BUILD.md#compare-wallet-and-explorer-after-restart) checks the same API against an independent local index. The browser example shows a separate disconnected demo with test funds.

## Reproduce the checks

Run these from the project root with a fresh destination for each live report. Each command with `--vm-tools` needs the [isolated VM tools](../lab/README-base.md). The P2P trials check the receiver's snapshot inside C, the miner's independent index inside B and ledger agreement. Browser interaction and HTTP tests run separately against the disconnected daemon.

```sh
node --test --test-isolation=none --test-reporter=spec
node lab/verify-freshness.mjs
node lab/check-freshness.mjs bin/qbitd-lab
node lab/verify-backup-set.mjs
node lab/check-backup-interruption.mjs bin/qbitd-lab
node lab/check-stage-restore.mjs bin/qbitd-lab bin/qbitd-p2p
node lab/verify-requests.mjs
node lab/check-request-recovery.mjs bin/qbitd-lab
node lab/check-request-change.mjs bin/qbitd-lab
node lab/check-receive-session.mjs bin/qbitd-lab
node lab/check-receive-spend.mjs bin/qbitd-lab
node lab/check-wallet-view.mjs bin/qbitd-lab
node lab/check-wallet-session.mjs bin/qbitd-lab
python3 -B lab/requests.py bin/qbitd-p2p ../requests-processes.json
python3 -B lab/requests.py bin/qbitd-p2p ../requests-guests.json --vm-tools "$HOME/qbit-vm-tools"
python3 -B lab/freshness.py bin/qbitd-p2p ../freshness-proc.json
python3 -B lab/freshness.py bin/qbitd-p2p ../freshness-vm.json --vm-tools "$HOME/qbit-vm-tools"
python3 -B lab/backup-set.py bin/qbitd-p2p ../backup-proc.json
python3 -B lab/backup-set.py bin/qbitd-p2p ../backup-vm.json --vm-tools "$HOME/qbit-vm-tools"
```

See the wallet comparison results, backup acceptance notes and saved request checks for observations and limits.
