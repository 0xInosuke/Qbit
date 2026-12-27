# Qbit native block explorer

Watch a private Qbit Core 32.1 regtest node produce blocks and follow payments from the mempool into the active chain. Use disposable test coins only. Run all commands from the extracted `Qbit/` directory or repository root with Node.js 24.8+ and native ML-DSA-65 support. No npm installation is needed.

## Watch a payment

The Linux x86-64 archive includes the daemon for Debian 13 with OpenSSL 3.5 and SQLite 3.

```sh
node native/demo.mjs --binary bin/qbitd-lab
```

Open [the explorer](http://127.0.0.1:4848/) on the same computer. The terminal also prints a direct link to a new 7 QBIT test payment. The demo creates a temporary encrypted wallet, mines through height 101 and submits the payment on a disconnected chain. Its timer mines a block every 15 seconds up to height 4,095. This is a lab trigger. The consensus target is unchanged. Use `--seconds 30` for a longer viewing window or `--port 4849` for another local port. The interval accepts 3–3,600 whole seconds. Ctrl+C stops the demo and removes its temporary data.

## Follow a payment output

Open the transaction and choose a numbered output under **Outputs**. In the demo, **Output 0** selects the 7 QBIT payment. The other output is change. A different transaction can use a different order. Check the amount and destination before relying on a link.

The bookmark `#q=<txid>&vout=0` identifies one output even if its transaction moves to another block. **Pending** means the local mempool contains it. **Confirmed** links to its current block. After a reorganization, the receipt can return to pending or disappear from this node. The output amount stays fixed even after a later spend. **Address balance** includes other transfers and spends at the same address.

**Live** means the reader can refresh its local data. A node with zero connected peers can be behind. **Stale** means a refresh failed and the page still shows the last complete snapshot. A receipt alone cannot establish wallet ownership, current unspent status or irreversible settlement.

For JSON, use `GET /api?q=<txid>&vout=0`. Supply a 64-digit hexadecimal transaction ID and one decimal output index from 0 through 4294967295. Leading zeros, repeated keys, lists and pagination are invalid here and return HTTP 400. A valid lookup returns `type: "receipt"` with snapshot metadata in `info`, address totals in `account` and the selected output in `item`. Amounts are in satoshis. Pending outputs have zero confirmations and null `height` and `blockHash`. Unknown outputs, coinbase outputs and outputs without a standard address return `type: "missing"`.

The [locked wallet receipt command](../core/PAYMENT-STATUS.md#match-a-reviewed-payment-to-the-explorer) returns a bookmark fragment for the reviewed recipient. It uses the disconnected review daemon. Run the explorer against that same data directory and RPC port. A separate demo creates its own chain and will not contain the payment.

### Manual browser check

1. Open the printed payment link before the first timer tick. Check for zero confirmations, a fee of 0.00002910 QBIT (2,910 sat) and a 7 QBIT recipient output.
2. Follow the recipient address. At block 102 the pending credit should become a confirmed balance. Search for `102`, open its full block hash and follow the transaction ID back to the payment.
3. Check the second page of **Blocks** and **Transactions**. Pause live refresh, wait for a block and resume. The visible page polls every three seconds. Pausing the page leaves the demo timer running.

## Build from source

Use the [Linux build prerequisites](../core/README.md#run-the-checks) and a new output directory. The source archive contains the pinned upstream tarball.

```sh
JOBS=4 QBIT_FAST_BUILD=1 bash core/build.sh ../qbit-build upstream/bitcoin-32.1.tar.gz
node native/demo.mjs --binary ../qbit-build/bin/qbitd-lab
```

## Read an existing private node

For a running, unpruned [loopback node](../core/P2P-BUILD.md#run-locally), supply its absolute data directory and matching RPC port. The standalone server reads without creating wallets, signing, submitting transactions or mining. Stopping it leaves the node running.

```sh
node native/server.mjs --datadir "$HOME/qbit-hub" --rpcport 19101 --port 4848
```

Use distinct ports from 1 to 65535. HTTP defaults to 4848. Both services use `127.0.0.1`. Keep them on a trusted single-user machine without port forwarding. Local HTTP clients can read the explorer without authentication. Verify the RPC listener before connecting. Run as the data directory owner, avoid symlinks and use private directory permissions. The reader reopens the owner-only `regtest/.cookie` for each request. Never share that file or enable HTTP or network debug logging.

The browser uses GET requests to `/api`, `/api?q=102` or `/api?list=blocks&page=2`. Searches accept a height, full block hash, transaction ID or address. Lists also support `transactions`. Pages contain up to 12 entries. Pending change is the net effect of local unconfirmed payments. Spendable funds exclude pending spends and rewards ineligible for the next block. This address-level estimate does not check wallet ownership, locks or other spending conditions. The transaction count includes coinbase transactions, the genesis transaction and the local mempool. A transaction row shows the sum of outputs including change. Address history shows the net change for that address.

The local JSON-RPC 2.0 reader allows exactly these calls.

```text
getnetworkinfo()                  getblockchaininfo()
getblockhash(height)              getblock(hash, 2)
getpeerinfo()                     help("getnewqbitaddress")
getmempoolinfo()                  getrawmempool(false, true)
getrawtransaction(txid, true)
```

Each RPC reply is limited to 16 MiB and 30 seconds. The in-memory index supports height 4,095, 20,000 total transactions, 100,000 inputs and outputs combined and 1,000 mempool entries. Core validates the ledger. If a refresh fails, the last complete snapshot is marked **Stale**. Without a snapshot the API returns HTTP 503. A missing payment may still exist on another branch or peer.

## Verify and replay

```sh
node --test --test-isolation=none --test-reporter=spec test/native-*.test.mjs
node lab/check-native-http.mjs bin/qbitd-lab
node lab/verify-explorer.mjs
node lab/verify-native-receipt.mjs
```

The HTTP exercise runs fresh disconnected labs, checks the timer and follows a payment through confirmation, rollback and reconfirmation at height 104. The two verifiers read saved reports.

The optional browser exercise requires a locally available Playwright module and Chromium at `/usr/bin/chromium`. It runs the page against a disconnected daemon at desktop and mobile widths. Only the lab controller mines blocks and forces a rollback.

```sh
node lab/check-native-receipt.mjs bin/qbitd-lab
```

To keep an index open while its local daemon stops twice, follow the [payer restart exercises](../core/P2P-BUILD.md#compare-payer-restart-timings). The recorded observations distinguish local block reads from network traffic.

To repeat the live index exercise on three processes or three isolated Linux guests on one host, use the [P2P binary](../core/P2P-BUILD.md), new report paths and optional [VM tools](../lab/README-base.md). These runs check the index against the nodes' ledgers. Browser rendering is checked separately.

```sh
python3 lab/explorer.py bin/qbitd-p2p ../explorer-processes.json
python3 lab/explorer.py bin/qbitd-p2p ../explorer-vms.json --vm-tools "$HOME/qbit-vm-tools"
```
