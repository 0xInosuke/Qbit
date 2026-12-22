# Qbit · Private testnet v0.6

Qbit is a standalone blockchain prototype built from scratch. Sign a payment with ML-DSA-65, mine a block using proof of work and have a second node verify the ledger from genesis. Qbit borrows Bitcoin's unspent transaction output (UTXO) model and subsidy halvings. It has its own genesis block, addresses and transaction format. Its test unit is **Q**. It cannot transfer funds to or from Bitcoin mainnet.

Version 0.6 keeps the block and signature formats from v0.4 and v0.5. Each node can fetch and verify blocks from one to four preconfigured private peers in parallel. Three independent Linux virtual machines (VMs) demonstrated payment confirmation while one node was down and catch-up after it returned. The browser demo simulates three nodes in one process. Offline signing and private networking use separate command-line processes. After downloading the source, open the [private testnet acceptance report](plan.html) in a browser.

**Use only test coins with no monetary value.** The demo process can sign for all three wallets. Any local user who can reach the demo can operate those wallets. Keep it off the public internet. Never send BTC, import real keys or use it to hold funds. Stopping the web demo discards its wallets and in-memory ledgers. Standalone CLI nodes can save, load and sync public ledgers. A ledger cannot recover private keys.

## Browser demo

Use an official Node.js release with ML-DSA-65 support, version 24.8 or later. Testing used Node.js 24.22.3. Extract the archive and open a terminal in the Qbit directory containing this file. The web demo needs no third-party packages. The acceptance suite uses Linux, the OpenSSL CLI and a POSIX shell. The isolated VM tests also require the QEMU tools described below.

```sh
node server.mjs
```

Open [http://127.0.0.1:3717](http://127.0.0.1:3717) in a local browser. If that port is busy, set the `PORT` environment variable to a free port. Press Ctrl+C to stop the server. The page loads no external scripts or fonts.

1. **Check the starting balances.** On startup, node A mines block 1 for Alice, giving her 50 Q. Nodes B and C have only the genesis block and zero balances.
2. **Send a payment.** On A, keep the defaults and click **Sign and send**. Alice pays Bob 10 Q and receives 40 Q in change. Carol earns the 50 Q reward for block 2. Open **Block explorer** to inspect the payment, block hash and size.
3. **Verify the result.** Select B, click **Sync from A**, then **Verify chain**. Both nodes should show height 2, a supply of 100 Q, the same tip hash and balances of 40, 10 and 50 Q.
4. **Try a fork.** Mine a block on each of A and B with different miners. The branches have equal cumulative work, so each node keeps its own branch. Mine another block on one node, then sync the node with less work. Rewards unique to the old branch disappear. Payments that lost confirmation can return to the mempool if their inputs remain spendable and there is room.
5. **Verify an export.** In **Block explorer**, click **Export ledger**, then run `node verify.mjs path/to/downloaded-ledger.json`. Compare the height and tip hash. The verifier reads only the file and needs neither a wallet nor a network. A successful check establishes that the ledger follows the prototype's rules. The file alone cannot establish which history the network accepts.
6. **Queue a payment.** Select **Queue for later mining** and click **Sign and queue**. The confirmed balance stays the same. The available balance excludes the full value of each reserved input. Open **Mine**, click **Mine a block** and check the payment and change. An immediate send confirms only that payment.

### Simulate a node outage in the browser

Start a fresh demo at height 1. All three nodes run in one process. For testing across VMs, see [Run and verify a private network](#run-and-verify-a-private-network).

1. Select B and then C. Click **Sync from A** on each and check that all three nodes reach height 1. On C, click **Disconnect**. C can still sign, mine, verify and export locally.
2. Switch to A and enter a 7 Q payment from Alice to Bob. Select **Queue for later mining** and click **Sign and queue**. Confirmed balances stay unchanged.
3. On B, click **Receive from A** in **Local mempool**. The same payment should appear after validation. Open **Mine** and mine a block with Carol as the reward recipient.
4. On A, click **Sync from B**. A should receive one block. A and B should show balances of 43, 7 and 50 Q and empty mempools. C remains offline at height 1.
5. Select C and click **Reconnect**. Sync manually, then click **Verify chain**. All three nodes should now show the same tip. Reconnecting alone leaves the local ledger intact. The demo considers tied candidate branches in A, B, C order. When receiving pending transactions, it merges results from all online peers with the same tip.

## Standalone nodes and restart recovery

Each process needs its own ledger file and port. Open two terminals in the source directory. These examples start with new test ledgers and need no accounts, private key files or external services.

**Terminal A.** Generate a ledger containing one signed payment, then start node A.

```sh
node demo.mjs node-a.json
node peer.mjs --file node-a.json --port 3718
```

**Terminal B.** Create B's ledger on first startup, then pull and verify blocks from A.

```sh
node peer.mjs --file node-b.json --init --port 3719 --pull 3718 --delta --follow
```

- The two terminals should report different process IDs, the same `height` of 2, matching `tip` hashes and the same `supply` of 100 Q. You can also open [A's status](http://127.0.0.1:3718/status) or [B's status](http://127.0.0.1:3719/status) in a browser. Other standard endpoints include `GET /blocks` and `GET /sync?have=…`.
- Press Ctrl+C in terminal A. B retains the last history it verified. Stop B as well. Restart it alone with `node peer.mjs --file node-b.json --port 3719` and compare the height, tip hash and circulating supply. A can stay offline.
- Use `--init` only for new files. It refuses to overwrite an existing ledger. Omit it when reopening a ledger. You can verify a file first with `node verify.mjs node-b.json` or load a ledger exported from the browser.
- By default, `--pull` takes another local node's port. With `--link`, it selects a configured private peer. If no source passes validation on the initial pull, startup fails and preserves the original file. After a successful initial pull, `--follow` waits five seconds after each round before trying again. A node switches only to a fully revalidated chain with strictly greater cumulative work. Ties favor the local branch. Full sync is limited to 16 MiB.
- `--mine` takes a valid test address and mines one block at startup. The node holds no wallet private keys. You can copy an address from the demo, but its private key disappears when the demo stops.
- Give each process a separate file to avoid concurrent writers. Before replacing a ledger atomically, the writer verifies the previous tip and flushes the temporary file. Startup replays the chain from genesis and rejects corrupt files. If a power failure leaves a matching `.lock` file, stop all related processes using that directory, back up the ledger and verify it before removing the stale lock. If directory sync fails after replacement, reread the file to determine what actually persisted.
- The default read-only HTTP interface binds to loopback. Cross-host connections require explicit mutual authentication and preconfigured peers. There is no automatic discovery. Never proxy the ports to the public internet.

### Incremental sync and multiple sources

- Use `--delta` with `--pull`. The request lists recent local block hashes, then steps back toward genesis at increasing intervals, up to 32 hashes. The peer sends blocks after the matching common ancestor and sends zero blocks if the tips match. Deep forks can require retransmitting some known blocks.
- When a response contains changes, the node reconstructs the entire candidate chain locally and revalidates it from genesis. Incremental sync saves network traffic. The node still stores the full ledger on disk. It falls back to the older `/blocks` route only if the incremental route returns HTTP 404. The response and the reconstructed ledger each have a 16 MiB limit.
- Repeat `--pull` to select multiple peers, for example `--pull 3718 --pull 3719 --delta --follow`. Each round requests blocks from up to four sources in parallel and waits for all to validate, fail or time out before choosing a chain. Local mode takes only ports and connects only to loopback. Single-peer private mode still accepts a port alone. For multiple private peers, use registered private IPv4 addresses and ports, for example `--pull 10.17.17.1:4718 --pull 10.17.17.2:4718`.
- The node compares verified cumulative work. It keeps the local chain on a tie. If several better candidates tie, the first source in argument order wins. In follow mode, one unavailable source does not block the others. If all fail, the node retains its current ledger.
- The `sync` field in `/status` reports the most recent pull mode, counts of valid and failed sources and `receivedBlocks`, the total block count from valid sources. This includes duplicates from different peers. A full sync counts genesis. Incremental sync excludes the matched starting block.
- `sync.sources` lists each source in argument order, including its address, success status, received block count, tip hash, height and cumulative work. Failed sources include a `reason`. Private TCP connections have five seconds to connect. Each HTTP request has a total budget of 30 seconds, including the TLS handshake and transfer. A fallback or mempool pull starts a separate request. If all sources fail during startup, the node exits. In follow mode it keeps its ledger and retries.

## Offline test wallet and payments

The CLI wallet is independent of the demo wallets. The signer reads a local ledger and opens no network listener. These Bash examples use test coins with no monetary value. Two directories on one computer stand in for an offline signer and an online node. For physical isolation, run the signer on a disconnected device and transfer only the ledger and signed transaction between devices.

Create an encrypted backup on the signing device. Each time the function runs, enter the same dedicated test passphrase of 12–256 characters. The terminal hides your input. Keep the passphrase out of command arguments, scripts and project files.

```bash
function qbit_test_wallet() {
  local test_phrase
  IFS= read -r -s -p 'Enter the test passphrase ' test_phrase || return 1
  printf '\n' >&2
  printf '%s\n' "$test_phrase" | node offline.mjs "$@"
}
mkdir -p private
qbit_test_wallet create --wallet private/test.qwallet
cp -n private/test.qwallet private/copy.qwallet
qbit_test_wallet address --wallet private/copy.qwallet
```

Check that both commands report the same address. Use that public address for `PAYER`. Copy two different test addresses from the demo for `PAYEE` and `MINER`. Keep the backup and passphrase on the signing device. Set the public address variables needed on each device.

```bash
PAYER='replace-with-offline-test-wallet-address'
PAYEE='replace-with-recipient-test-address'
MINER='replace-with-miner-test-address'
```

1. On the node, run `node peer.mjs --file node-pay.json --init --mine "$PAYER"`. Wait for height 1, press Ctrl+C and copy the public ledger `node-pay.json` to the signing device.
2. On the signer, verify the ledger's source, the recipient and the amount. Run `qbit_test_wallet sign --wallet private/copy.qwallet --ledger node-pay.json --to "$PAYEE" --amount 2.5 --out pay.qtx`. Check the receipt, then send only `pay.qtx` back to the node.
3. On the node, run `node peer.mjs --file node-pay.json --mine "$MINER" --tx pay.qtx`. The node independently checks the signature, ownership and balance before mining. It needs no wallet. Expect height 2 and balances of 47.5 Q for the payer, 2.5 Q for the recipient and 50 Q for the miner. The node rejects a repeat submission.

Backups use Node's native scrypt and AES-256-GCM. The encrypted file exposes the public test address. Keep the file private. Lost passphrases cannot be recovered. The node checks each payment against the current ledger. Its signature does not bind it to a particular branch tip. This workflow has been tested only between local processes. It has not undergone an independent security audit or a test on physically isolated hardware.

## Mempool

You can split step 3 above across two launches. Press Ctrl+C after the first launch queues the payment. Use the second launch to mine it.

```sh
node peer.mjs --file node-pay.json --pool --tx pay.qtx
node peer.mjs --file node-pay.json --pool --mine "$MINER"
```

- Repeat `--tx` to submit multiple signed payments. Each can spend only confirmed outputs. The first valid transaction to reserve an input has priority. With `--pool` enabled, the `.pending` file alongside the ledger caches only public signed transactions. Use each ledger and its cache with only one node.
- Each pool holds at most 512 transactions and 4,000,000 bytes. The miner selects transactions that fit in the block in arrival order. The rest stay queued. On restart, mining or a chain switch, the node rechecks the pool and drops confirmed, conflicting or invalid transactions. The ledger is authoritative. The cache is written separately. During a chain switch with the pool enabled, valid local pending payments take priority. The node then tries to restore payments from the discarded branch in their original order. It skips confirmed payments, conflicts, payments that depend on unconfirmed parents and payments that exceed capacity.
- Queuing is local by default. `--relay` requires `--pool` and lets peers with access to the node read all pending signed transactions, including amounts and addresses. Enable it only on a trusted private network or loopback. Keep the device holding signing keys offline.

### Relay transactions between two processes

Continue from step 2 of [Offline test wallet and payments](#offline-test-wallet-and-payments). Use a fresh ledger and skip step 3 for now. Node B needs neither the signed transaction file nor the wallet backup.

1. Start A and queue the payment with `node peer.mjs --file node-pay.json --port 3720 --pool --relay --tx pay.qtx`.
2. In another terminal, run `node peer.mjs --file node-b2.json --port 3721 --init --pool --relay --pull 3720 --delta`. B should report 1 for both `pending` and `sync.relayAdded`. Stop B with Ctrl+C, keeping its ledger and mempool.
3. Set the miner address in B's terminal as above. Run `node peer.mjs --file node-b2.json --port 3721 --pool --relay --mine "$MINER"`. The mempool should be empty after confirmation.
4. Stop A and run `node peer.mjs --file node-pay.json --port 3720 --pool --relay --pull 3721 --delta`. A should receive exactly one block and clear the local pending payment. Verify that both nodes report the same `tip`, then stop them.

Enable relay on both nodes. A pulling node requests `GET /pending?tip=…` only from validated sources with a matching tip, then checks each signature and input. The `--relay` flag alone never pushes transactions. With `--follow`, the node attempts to fetch pending payments even when no blocks have arrived. The peer returns 404 when relay is off or 409 when its tip has changed. A failed relay leaves the validated ledger intact. Network transfer limits are 512 transactions and 4,010,000 bytes. Local capacity still limits admission.

## Run and verify a private network

### Three independent hosts

Assign addresses to A, B and C on an isolated private network. The examples use `10.17.17.1`, `10.17.17.2` and `10.17.17.3`. If you use other addresses, change them in both the configuration and the commands. Use the same source version and port number on all nodes.

Run this once on a trusted offline computer. The target directory must not exist yet.

```sh
mkdir -p private
node lab/create-mesh.mjs private/mesh 10.17.17.1 10.17.17.2 10.17.17.3
```

The tool takes two to five distinct RFC 1918 IPv4 addresses and creates the corresponding directories in order, starting at A and ending no later than E. Each directory contains the node's own `self.key` and `self.crt`, an address list in `link.json` and peer certificates numbered by list order, starting with `peer-0.crt`. TLS 1.3 uses conventional P-256 certificates for peer authentication. Transaction verification still uses ML-DSA-65. Certificates are valid for seven days.

Use a trusted channel to place each directory on its own host at `private/mesh/A`, `private/mesh/B` or `private/mesh/C`. Never give a host another node's private key. Keep directory permissions at 0700 and private keys at 0600. Check system clocks and peer certificates. When rotating certificates, update all affected configurations together and restart the nodes. Each host should expose the test port only to its designated peers.

On A, generate a test ledger and start the first node.

```sh
node demo.mjs node-a.json
node peer.mjs --file node-a.json --port 4718 --link private/mesh/A --pool --relay
```

On B, pull A's ledger. Use `--init` on the first launch.

```sh
node peer.mjs --file node-b.json --init --port 4718 --link private/mesh/B --pool --relay --pull 10.17.17.1:4718 --delta --follow
```

On C, select both configured peers. Check that `sync.validSources` is 2 on the initial sync.

```sh
node peer.mjs --file node-c.json --init --port 4718 --link private/mesh/C --pool --relay --pull 10.17.17.1:4718 --pull 10.17.17.2:4718 --delta --follow
```

Nodes pull data on request. In this example, A serves the ledger while B and C pull periodically. To let A catch up with other nodes too, wait until B and C have started. Stop A, then restart it with the same ledger and add `--pull 10.17.17.2:4718 --pull 10.17.17.3:4718 --delta --follow`. You can also stop B and restart it with C as a second source. Always omit `--init` when opening an existing ledger. Follow the [three-VM lab guide](lab/README-base.md) to automate the full outage, payment and cross-check scenario.

### Legacy two-node configuration

Work only on an isolated private network. The default binding is `127.0.0.1`. Replace the two sample addresses below with the hosts' actual private IPs. Generate two configurations in a trusted temporary directory and give each host only its own directory. Keep `self.key` at mode 0600 and never transfer the other host's private key. Each node verifies the exact pinned peer certificate and IP. Certificates last seven days. TLS 1.3 uses conventional P-256 certificates for authentication. Transaction signatures independently use ML-DSA-65.

```sh
mkdir -p private
sh lab/create-link.sh private/pair 10.17.17.1 10.17.17.2
```

On A, run these commands from the source directory. B only needs its own configuration in advance.

```sh
node demo.mjs node-a.json
node peer.mjs --file node-a.json --port 4718 --link private/pair/A
```

On B, use the following command for the first launch. Omit `--init` on subsequent launches.

```sh
node peer.mjs --file node-b.json --init --port 4718 --link private/pair/B --pull 4718 --delta --follow
```

The [reproducible VM tests](lab/README-base.md) use two or three independent Linux VMs with separate kernel instances and ext4 disks on a single physical host. Running the tests requires no public network, cloud account or real assets.

## Headless demo and verification

```sh
node demo.mjs
node verify.mjs example.json
node --test --test-isolation=none --test-reporter=spec
```

The first command runs the whole demo in memory. Use `node demo.mjs my-run.json` to export the ledger to a new file as well. The second command checks the bundled public example. Expect height 2, a supply of 100 Q and tip hash `000854c583bc313395e94e76fea575956a83092fd41012dd76cb337d18545794`. Each new demo generates fresh wallets, so its hashes will differ. The test suite briefly starts local HTTP listeners and child processes and shuts them down on completion.

## Protocol rules

| Area | Rules in v0.6 |
| --- | --- |
| Issuance | Genesis pays no reward. There is no initial allocation. Blocks 1 through 210,000 pay 50 Q each. The subsidy halves every 210,000 blocks, rounded down to the smallest unit. The cap is 21 million Q. The schedule allows a total of 20,999,999.9769 Q. Halvings have no fixed calendar dates. |
| Amounts | 1 Q equals 100,000,000 base units. The ledger uses safe integers only. The web API transmits decimal strings. |
| Transactions | One signer can combine multiple unspent outputs they own. Total input value must equal total output value. Fees are zero. Outputs created in a block become spendable in the next block. |
| Signatures | The native Node.js crypto library implements ML-DSA-65, specified in [NIST FIPS 204](https://doi.org/10.6028/NIST.FIPS.204). The SPKI DER public key occupies 1,974 bytes and the signature 3,309 bytes. Both travel as standard Base64. A full example block with one payment and change takes about 7.8 kB. |
| Addresses | Append the lowercase hexadecimal SHA-256 digest of the DER public key to `qdev1`. For the checksum, append the first eight hex characters of the SHA-256 digest of that entire string. |
| Transaction and block identifiers | The network keeps `qchain-devnet-v1` for compatibility with ledgers and signatures from before the rename. Signing messages, transaction IDs, reward outputs, transaction lists and block headers each use distinct domain tags. Fixed-order JSON arrays define the encoding. Transaction IDs exclude signatures. The block commitment covers signatures and transaction order. |
| Mining and sync | Append an eight-byte big-endian nonce to the encoded block header and apply SHA-256 twice. Blocks 1–4 use 12 difficulty bits. From block 5 onward, the header includes a timestamp in seconds and the difficulty. The hash must begin with the required number of zero bits. Work per block is 2 raised to the difficulty in bits. Genesis contributes zero. The valid chain with greater cumulative work wins. |
| Capacity | A block holds at most 1,000,000 bytes of compact JSON and up to 256 regular transactions. Each transaction allows up to 256 inputs and 256 outputs. The web demo limits the chain to 500 blocks. The CLI verifier accepts files up to 16 MiB. |

## Difficulty and compatibility

- From block 5, timestamps must increase strictly and stay within 120 seconds ahead of the local clock. Retargeting starts at block 11 and repeats every six blocks. The previous six timestamps span five intervals with a combined target of 50 seconds. Below 35 seconds, difficulty rises by one bit. Above 70 seconds, it falls by one bit. It stays unchanged from 35 through 70 seconds inclusive. Difficulty ranges from 9 to 16 bits.
- Run `node simulate.mjs` to reproduce five seeded simulations of 600 blocks each. The target is 10 seconds per block. Short windows and difficulty limits can move the actual average away from the target. The test parameters offer no guarantee of stability or resistance to attacks.
- **Older ledgers.** Qbit retains the original network ID, genesis block and block format at heights 0–4. Fixed-difficulty ledgers from older versions at height 5 or above cannot be imported directly. Keep the old files and verify them with the matching version. Do not mix those versions on one test network.

## Scope of validation

ML-DSA-65 protects transaction signatures. Low difficulty, short adjustment windows and full-chain replay suit private functional testing. The tests did not cover failures across physical machines, an independent security audit, public stress testing or custody of real assets. Keep valuable keys out of the web and offline signing examples. The VMs shut down after the private tests. A public testnet and mainnet launch are outside this release's scope.

## Acceptance records

See the [development log](PROGRESS.md) for release history. The v0.6 records cover [91 tests](evidence/v0.6/regression.txt), [three-VM recovery](evidence/v0.6/mesh.json), [two-VM relay](evidence/v0.6/relay.json), [reconnection after a partition](evidence/v0.6/basic.json) and [a fork after a difficulty adjustment](evidence/v0.6/retarget.json). The VM records use UTC. The report uses Singapore time.

From the release root, run `node lab/verify-evidence.mjs` to check SHA-256 digests for 16 distinct files, key events in the four lab runs and the test counts offline. This check cannot authenticate the records or replace a rerun. Editing tested files changes their digests. Keep the original release for comparison. Earlier records remain in `evidence/v0.5/` and at the top level of `evidence/`.

## Source guide

- `mempool.mjs` manages pending transactions. `difficulty.mjs` and `simulate.mjs` handle retargeting and simulation.
- `link.mjs` handles mutual authentication on the private network. `lab/` contains the VM test tools.
- `offline.mjs` and `backup.mjs` provide offline signing and encrypted test backups.
- `wallet.mjs` generates keys, derives addresses, signs messages and verifies signatures.
- `chain.mjs` manages the UTXO set, mining, amount checks and full-chain replay.
- `peer.mjs` serves the read-only node API. `sync.mjs` handles incremental transfers and candidate chain reconstruction. `store.mjs` verifies, saves and restores ledgers.
- `server.mjs` and `web/` provide the local node console and block explorer.
- `demo.mjs`, `verify.mjs` and `example.json` provide a headless demo and a verifiable sample ledger.
- `test/` covers wallets, transactions, issuance, sync, rollback on errors and HTTP access restrictions.
