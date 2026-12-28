# Native loopback P2P profile

This optional developer build uses Bitcoin Core 32.1's peer protocol, validation, transaction relay and mining code with the Qbit changes. Use a disposable Linux lab with no external route. All test coins are valueless. The older `qbitd-lab` and `qbitd-reference` binaries keep P2P disabled.

## Build offline

Use the toolchain from the [Core build instructions](README.md#run-the-checks) and the pinned 32.1 source tarball. From the Qbit root, choose a new build directory outside the repository.

For v0.12-dev.27 through v0.12-dev.33 the source ZIP and Git bundle share a separate
`Qbit-bitcoin-32.1.tar.gz`. Verify the delivery manifest, then either
pass its path as the final build argument or place a copy at
`upstream/bitcoin-32.1.tar.gz` for the examples below. The script checks
the upstream digest before extracting any files. The Node tests and
the recorded trial verifier run without the tarball.

```sh
JOBS=3 bash core/build-p2p.sh ../qbit-p2p-build upstream/bitcoin-32.1.tar.gz
```

The script verifies the tarball, prepares the same Core and wallet patches as the offline lab, applies [the loopback patch](qbit-p2p-32.1.patch), compiles the easy regtest profile and runs the compiled rule check. The result is `../qbit-p2p-build/bin/qbitd-p2p`. Set `QBIT_FAST_BUILD=1` to disable C++ optimization for a local test build, or `QBIT_PREPARE_ONLY=1` to stop after preparing the source.

## Run locally

Use fresh absolute data paths. Assign distinct ports to the RPC listener, the P2P listener and each outgoing peer. Both commands below are for the same isolated host. Start each daemon in its own terminal and use Ctrl+C to stop it.

```sh
mkdir -m 700 "$HOME/qbit-hub"
../qbit-p2p-build/bin/qbitd-p2p -regtest -datadir="$HOME/qbit-hub" -rpcport=19101 -qbitport=19201
```

```sh
mkdir -m 700 "$HOME/qbit-leaf"
../qbit-p2p-build/bin/qbitd-p2p -regtest -datadir="$HOME/qbit-leaf" -rpcport=19102 -qbitport=19202 -qbitpeer=19201
```

The hub accepts inbound connections only. Repeat `-qbitpeer=<port>` for up to four fixed outbound connections. The port options accept decimal integers from 1 through 65535 without leading zeroes. Every endpoint uses IPv4 address `127.0.0.1`. The default RPC cookie is in the dedicated data directory under `regtest/.cookie`. Keep it private. The earlier offline wallet client requires networking to be off. Use the dedicated [native P2P test](check-p2p.mjs) for a disposable payment workflow.

## Isolation boundaries

- The binary builds a fixed argument list. It ignores config and settings files and disables DNS, automatic peer selection, seeds, proxy configuration, Tor listening, interface discovery and router port mapping. Qbit regtest retains network magic `51424954`.
- The socket wrapper checks the exact IPv4 address on bind, connect and accept, including RPC. Manual outbound dialing is limited to the supplied peer ports. The RPC server omits `addnode`, `addconnection`, `addpeeraddress` and `sendmsgtopeer`. Toggling `setnetworkactive` does not relax the endpoint restrictions.
- Local peer sockets do not authenticate other users of the same machine. Run only on a trusted single-user lab host or isolated guests. Never expose these ports through public forwarding or use a real wallet. An external mutually authenticated private transport must enforce peer identity if sockets are bridged between guests.

## Check a native payment, confirmation and competing branch

From the Linux x86-64 archive root, use Node 24.8+ and the bundled `bin/qbitd-p2p`. The private test executable uses the fast development build. For a source build substitute the output path from the first section.

```sh
node core/check-loopback.mjs bin/qbitd-p2p
node core/check-p2p.mjs bin/qbitd-p2p
node lab/verify-wire.mjs
```

The first two commands create temporary local nodes and clean up after shutdown. The last command checks the archived evidence. For a three-guest run, prepare the [Debian VM tools](../lab/README-base.md), use only a trusted local executable and a fresh report path, then run the command below. Python 3.11+, Node 24, OpenSSL and QEMU TCG are required. The runner calls `ldd` on the daemon.

```sh
python3 -B lab/wire.py "$HOME/qbit-vm-tools" bin/qbitd-p2p "$HOME/wire-run.json"
```

The harness provisions three independent Linux kernels and ext4 disks with anonymous socketpair Ethernet, no host bridge and no external route. Each guest runs its own daemon and [TLS link](wire-links.mjs). The hub B has the private address `10.17.17.2`. A and C connect to local port 4712. Their TLS clients dial B at its pinned IP and port 4720. B checks the client IP and leaf certificate before passing the stream to its own native listener on 127.0.0.1 port 4711. Each endpoint uses TLS 1.3 and a dedicated application protocol. These ports are reserved for the lab, with RPC on a separate ephemeral loopback port. Never put an RPC listener on a wire port.

The link transports bytes with stream backpressure. Core negotiates the native protocol, relays unconfirmed transactions, downloads blocks, validates the chain and removes disconnected rewards. No RPC method forwards transactions or blocks between nodes. The supervisor passes the public receiving address and test commands over serial. It records observations and never sends the transaction or block payload. The older private relay is unused during this exercise.

Use a trusted, dedicated VM for each node. A local program on a compromised guest could access that guest's loopback listener. This is an isolated development configuration. Do not deploy it on a public network.

## Recover a payer before its first confirmation

Run this in a disposable, isolated Linux lab with Python 3 and Node 24.8 or newer in the 24 series. Give each trial a new report path. The first command uses three local processes. The second requires the [guest tools](../lab/cluster.py) and uses three Linux guests with mutually authenticated links on the private virtual network.

```sh
python3 -B lab/payer-offline.py bin/qbitd-p2p payment-process.json
python3 -B lab/payer-offline.py bin/qbitd-p2p payment-vm.json --vm-tools "$VM_TOOLS"
```

A pays C through B. The controller kills its own disposable A daemon after all three nodes see the pending transaction. B mines while A is offline. Before restarting A, [the interruption helper](../lab/interrupt-recovery.mjs) checks the directory chain, rejects a pool dump and removes a remaining RPC cookie only if the original private file still matches. Use an exclusively owned test directory. These checks assume no concurrent path changes by another process. Never point the trial at a live wallet.

The [recovery sequence](../lab/payer-resume.mjs) records each completed check in order.

| Stage | Required observation |
| --- | --- |
| `preflight` | The old child exited by SIGKILL. The cookie and pool dump are absent. |
| `startup` | The new daemon is ready for local RPC. |
| `connection` | A is connected to B. |
| `download` | A reaches 102 with a loaded pool and measured block or compact block traffic. |
| `inclusion` | No wallet is loaded. The pool is empty and the block contains exactly the expected payment after the coinbase. |
| `wallet-load` | The payer wallet loads by name. |
| `accounting` | The locked wallet agrees with the confirmed payment and fee. No transaction bytes have been sent since restart. |
| `ledger` | Level 4 verification succeeds and the UTXO set belongs to the downloaded tip. |
| `status` | Height, tip, empty pool and the single active link still agree. |

The controller compares A's result with B and C before shutdown. A caught recovery error emits only a fixed phase and category, plus an optional known RPC method or source location. A controller timeout or guest termination can prevent the diagnostic from arriving. No automatic retry runs inside this exercise. See the evidence and limits.

## Compare payer restart timings

The [payer controller](../lab/payer-reorg.py) spends one test reward, disconnects the recipient and stops the payer daemon after the first confirmation. The recipient builds a higher-work branch without the payment. The miner switches branches and confirms the payment again at height 104.

Run one command per timing with a fresh output path. These exercises deliberately terminate the controller's own disposable payer daemon after flushing chainstate. They require Python 3 and Node 24.8 or later in the 24 series.

```sh
python3 -B lab/payer-reorg.py bin/qbitd-p2p late.json
python3 -B lab/payer-reorg.py bin/qbitd-p2p pending.json --return-pending
python3 -B lab/payer-reorg.py bin/qbitd-p2p repeat.json --repeat-crash
python3 -B lab/payer-reorg.py bin/qbitd-p2p delayed.json --mine-offline
```

| Output | Payer behavior |
| --- | --- |
| `late.json` | Returns after the new confirmation and loads its wallet after synchronization. |
| `pending.json` | Returns before the new confirmation. The pool already contains the payment before wallet load. |
| `repeat.json` | Stops again with the payment pending, restores it from the wallet offline and rejoins before mining. |
| `delayed.json` | Follows the same two restarts and stays offline until the miner and recipient agree at 104. |

For the [three-guest setup](../lab/cluster.py), append `--vm-tools "$VM_TOOLS"` with the local guest tool directory. The guests communicate through mutually authenticated links on a private virtual network. See the recorded results for replay instructions and scope.

### Diagnose a restart during a reorganization

In [the traced exercise](../lab/payer-reorg.py) A first records the original confirmation at 102. The controller stops only its own disposable payer daemon. C supplies a higher-work branch to B. A restarts against that branch and checks the pool and the disconnected block before loading the wallet. The two-stop timings also interrupt A at 103 with the payment pending.

Every successful recovery event includes an ordered `recovery` list. The last two entries check node status and the local explorer index. The [guest](../lab/payer-reorg-guest.mjs), controller and [offline verifier](../lab/verify-payer-reorg.mjs) must agree on the order.

| Command | What to look for before the final status and index checks |
| --- | --- |
| `resume`, `resume-pending`, `resume-twice` | Start with the old child stopped, verify replacement blocks, check pool membership and compare wallet accounting. |
| `cold-start` | Wait for the second restart to become isolated. Check an empty pool, no loaded wallet, the original unspent input and the ledger at 103. |
| `restore-pool` | Check isolation and an unchanged empty pool, then load the wallet. One original signed transaction must return. |
| `rejoin` | Reconnect before mining. Compare the pending payment, pool sequence and UTXO set at 103. |
| `catch-up` | Reconnect after B and C reach 104. Check block traffic, confirmation and exactly one pool removal. |

Both stops use the same [interruption checks](../lab/interrupt-recovery.mjs) as the first-confirmation trial. These checks require a private, exclusively controlled directory. They do not provide atomic protection against a concurrent writer.

For a recovery command such as `cold-start`, read the controller error as follows.

- `A cold-start controller-timeout` means the controller received no reply within 150 seconds. The guest's last phase is unknown.
- `A cold-start guest-error isolation timeout` means the guest itself reported a timeout while checking isolation.
- `A cold-start guest-exit` means the command pipe closed or the reply stream ended.
- `invalid-diagnostic` and `invalid recovery sequence` indicate that the controller rejected the response.

The guest reports a fixed error category without raw exception text or RPC arguments. These commands do not retry. Preserve the first failure and use a fresh output path for any new trial. Replay the saved results with `node lab/verify-reorg-recovery.mjs`.

### Check a missing recovery reply

Run the negative control with a new report path on a trusted, isolated Linux host. The second command requires the local guest tool directory. Both use temporary wallets and valueless regtest coins.

```sh
python3 -B lab/payer-reorg.py bin/qbitd-p2p exit-process.json --exit-on-resume
python3 -B lab/payer-reorg.py bin/qbitd-p2p exit-guests.json --exit-on-resume --vm-tools "$VM_TOOLS"
```

Use `--return-pending` for the matching successful path. With `--exit-on-resume`, the [dedicated entry point](../lab/payer-exit-guest.mjs) enables an early exit. After B and C agree on the competing branch at 103, the controller sends A the same `resume-pending` command in both paths.

In the negative control, A checks that its previous daemon stopped and that no RPC cookie or pool dump remains. It acknowledges the command with an `exit-barrier` marker, then exits the guest program before it starts a new daemon. In the VM exercise the guest's init script unmounts the disk and powers the VM off. This exercise measures a controlled exit over a live command pipe. Host loss and abrupt disk failure remain untested.

The [controller](../lab/payer_exit.py) requires the correct marker, end of the reply stream, a zero child exit status and no trailing event. For a local process the status belongs to Node. For a VM it belongs to QEMU. The VM check also requires a kernel power-down line and rejects an init error marker even when QEMU exits with zero status. The marker and final read share one 150-second deadline. A timeout, wrong boot identity, duplicate marker or normal recovery reply fails the control. A structured guest error retains its phase and category. The normal recovery paths reject the marker.

A successful negative control records `expected_failure` as `A resume-pending guest-exit`. Only B and C can then confirm and audit the transaction at height 104. A has no success event, recovery trace, final wallet observation or normal halt event. Verify the recorded trials with `node lab/verify-payer-exit.mjs`.

### Restart the payer from its original disk

Use the loopback build and a fresh report path on an isolated Linux host. The second command also needs the private VM tools. Both commands create disposable regtest wallets.

```sh
python3 -B lab/payer-reorg.py bin/qbitd-p2p reboot-proc.json --reboot-after-exit
python3 -B lab/payer-reorg.py bin/qbitd-p2p reboot-vm.json --reboot-after-exit --vm-tools "$VM_TOOLS"
node lab/verify-payer-reboot.mjs
```

The first two commands run live trials. The last command checks the archived reports without starting Core. For a fresh report, run the following command from the same checkout. Change the filename and use `true` for the VM trial.

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifyCurrentReorg } from "./lab/verify-payer-reorg.mjs";
  verifyCurrentReorg(JSON.parse(readFileSync("reboot-proc.json")), false, "reboot");
'
```

The [controller](../lab/payer_reboot.py) records the device and inode of A's data directory or VM image before A exits. B and C must settle the original payment at 104 without A. Only then may a fresh process open the same storage. The VM controller requires four unique guest boots across the three nodes and checks both shutdowns of A.

The [startup gate](../lab/payer-reboot-guest.mjs) keeps the VM interface down or rejects loopback forwarding while the returning payer loads its chain. At the first checkpoint Core has no network connections, no loaded wallet before the explicit load, and no pool dump. A derives the transaction from its own block at 102, opens the existing locked wallet and rebuilds its explorer index. The host checks the old tip, UTXO hash and signed debit before sending the single word `resync`.

A then reaches B through a loopback connection or the authenticated VM link. It must find the old block outside the active chain, two empty replacement blocks and the same signed payment at 104. The checks cover both outputs, the spent input, the wallet's confirmation, the explorer's address histories, the empty pool and the peers' UTXO hashes. The fresh peer connection must carry block data and report zero bytes of `tx` messages through the recovery check.

The harness stops its own daemon with SIGKILL. The guest program exits at a controlled checkpoint and the VM shuts down normally. Abrupt loss of a VM, power failure and recovery across physical hosts require separate trials.

### Reboot while a payment is pending on the replacement branch

Use a fresh report path in an isolated Linux lab. The VM command requires the local guest tools. These trials use only the dedicated loopback build and disposable regtest wallets.

```sh
python3 -B lab/payer-reorg.py bin/qbitd-p2p cold-proc.json --reboot-while-pending
python3 -B lab/payer-reorg.py bin/qbitd-p2p cold-vm.json --reboot-while-pending --vm-tools "$VM_TOOLS"
```

This timing starts from a payment that B confirmed at 102. A misses a reorganization while its daemon is stopped. B and C now agree on a higher-work branch at 103 on which the same signed transaction is pending. A's worker exits at the controlled checkpoint. On a VM the controller also requires an orderly power-down. B waits for A to return before it mines again.

The fresh worker must pass three checks in order.

1. **Original disk at 102.** Keep the network path closed. With no pool dump, load the existing wallet, verify its locked balance and recover the original transaction from disk. The host compares the old block and payment with the initial observation.
2. **Pending at 103.** The host sends only `resync-pending`. A samples an empty pool, opens its path to B and verifies that the original block has left the active chain. The exact signed bytes must be in the pool. The original input remains unspent in the ledger and spent in the pool view. The wallet shows no confirmation, no spendable change and one pending change amount. B and C must agree with this ledger before B can mine.
3. **Settled at 104.** The miner must still have both peers. A requires a direct successor of the observed block at 103 and the same peer connection. The pool must be empty, the payment confirmed once, and the original change amount spendable. The explorer must agree on both outputs. All three nodes must agree on the final UTXO hash.

The new process measures its own mempool sequence. Each transition must advance it by exactly one. The sequence is never compared across restarts. Zero `tx` message bytes on A's observed connection excludes a separate transaction relay during the check. It does not exclude block or other network traffic.

For comparison, use `--return-pending` to keep the worker alive and load its wallet after the node synchronizes, or `--reboot-after-exit` to restart the worker only after settlement. Each option requires a separate run and a unique report path.

Replay a new process report from the matching checkout. Substitute `cold-vm.json` and `true` for the guest trial.

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifyCurrentReorg } from "./lab/verify-payer-reorg.mjs";
  verifyCurrentReorg(JSON.parse(readFileSync("cold-proc.json")), false, "cold");
'
```

Use `node lab/verify-payer-cold.mjs` to replay the archived trials. The offline verifier checks the order of observations, source digests, boot identities, wallet and explorer records. It does not start a node.

### Compare wallet and explorer after restart

The two full restart commands above also open a private wallet viewer on A's loopback interface. To compare both timings, run the following with unused output paths. Add `--vm-tools "$VM_TOOLS"` to either live command for the isolated Linux guest version.

```sh
python3 -B lab/payer-reorg.py bin/qbitd-p2p before-settlement.json --reboot-while-pending
python3 -B lab/payer-reorg.py bin/qbitd-p2p after-settlement.json --reboot-after-exit
node lab/verify-payer-view.mjs
```

The last command checks the saved trials. For newly produced files, use the `verifyCurrentReorg` example above with the scenario `cold` or `reboot` and pass `true` for a VM report.

The [viewer check](../lab/payer-view.mjs) keeps one session open from A's offline observation through settlement. It rejects an unauthenticated request at every checkpoint, then injects a read error between the viewer and its RPC reader. This does not stop the daemon or disturb block downloads. The first error must yield HTTP 503. Later errors must preserve the exact previous snapshot and timestamp, mark it stale and clear the lock status. The report saves only the previous height and tip from that response.

A fresh authenticated read must match the explorer's height, tip, peer count and change balance. A's outgoing payment produces no receipt in its own overview. On shared blocks, the replay checks the recipient output against C's own wallet RPC. The [viewer tests](../test/wallet-stale-ui.test.mjs) separately exercise the page's handling of expired data.

### Check the receiving page through a branch switch

Use fresh report paths from the extracted Linux package. The second command requires the local [isolated VM tools](../lab/README-base.md). Both use disposable wallets and valueless private regtest coins.

```sh
python3 -B lab/requests.py bin/qbitd-p2p receiver-proc.json --viewer
python3 -B lab/requests.py bin/qbitd-p2p receiver-vm.json --viewer --vm-tools "$VM_TOOLS"
```

C saves two requests for 7 test QBIT each and backs up its wallet before A pays the first address. B runs a wallet-free explorer and mines the original confirmation while A is disconnected. C restarts its daemon and restores that backup into a differently named wallet on the same data volume. Its local reservation directory remains available. A builds two competing empty blocks. After reconnection, B and C must agree that the payment is pending before B mines it again.

With `--viewer`, C starts two loopback-only viewers and checks that each rejects the other session's credential. The [probe](../lab/receiver-view.mjs) checks both cached responses during actual daemon shutdown. It also injects a viewer read failure before each of the four payment audits. Both views must hide addresses, request details, receipt rows and signing status on failure. After restore both new viewers reject both old credentials. Only public observations enter the report. No URL, credential or backup crosses to the controller.

Use the following offline check for the two files produced above. It requires the same controller, guest modules, UI assets and binary digest as the live run.

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifyReceiverView } from "./lab/verify-receiver-view.mjs";
  for (const mode of ["proc", "vm"]) {
    const report = JSON.parse(readFileSync("receiver-" + mode + ".json"));
    verifyReceiverView(report, mode === "vm");
  }
'
```

Use `node lab/verify-receiver-view.mjs` to inspect the archived trials and their payer and disconnected controls. Omitting `--viewer` runs the original two-request exercise without starting HTTP servers.

### Spend a recovered receipt

Use Node 24 in the extracted Linux package and choose unused output paths. The first command uses three private loopback daemons. The second requires the [isolated VM tools](../lab/README-base.md) and uses three Linux guests on one host.

```sh
python3 -B lab/spend.py bin/qbitd-p2p spend-proc.json
python3 -B lab/spend.py bin/qbitd-p2p spend-vm.json --vm-tools "$VM_TOOLS"
```

A and C each create a receiving request. C takes an encrypted backup before A funds its wallet. A mines one 50 QBIT reward to its wallet and 100 blocks to an unrelated script. A then pays C 7 QBIT. Only B connects the two nodes. It relays and mines the payment without loading a wallet.

After confirmation, C unloads the original wallet and restores the backup under a new name. Its daemon, chain and request directory remain in place. The driver briefly unlocks the restored wallet to send 2.5 QBIT to A's reserved address. The read-only viewer has no signing endpoint. B relays and mines the return payment.

Each node finds the transactions in its own pool and blocks. The driver supplies destinations, never raw transactions or transaction IDs. Compare the two transaction digests, input references, relay byte counters, chain tips and UTXO hashes. At height 102 the return payment removes the received output from the pool-aware inventory before it disappears from the confirmed set. The explorer keeps the original receipt and counts the full debit once. Its block read count covers the index alone and excludes direct ledger checks.

To check both reports offline against the installed sources and pinned binary digest, run the following command from the package root.

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifySpend } from "./lab/verify-spend.mjs";
  for (const mode of ["proc", "vm"]) {
    const report = JSON.parse(readFileSync("spend-" + mode + ".json"));
    verifySpend(report, mode === "vm");
  }
'
```

Run `node lab/verify-spend.mjs` to check the archived trials, including the separate reorganization and disconnected controls. The spend exercise uses only disposable private regtest keys and coins. It does not simulate a lost disk or reorganize the return payment.

### Replace the block confirming a return payment

Start with the [recovered receipt exercise](#spend-a-recovered-receipt). Use the same Linux package and unused output paths. Run either topology or both. Each command creates independent wallets with temporary keys and valueless private regtest coins.

```sh
python3 -B lab/spend.py bin/qbitd-p2p fork-a-proc.json --fork A
python3 -B lab/spend.py bin/qbitd-p2p fork-c-proc.json --fork C
python3 -B lab/spend.py bin/qbitd-p2p fork-a-vm.json --fork A --vm-tools "$VM_TOOLS"
python3 -B lab/spend.py bin/qbitd-p2p fork-c-vm.json --fork C --vm-tools "$VM_TOOLS"
```

1. Wait until all three nodes see the signed return in their pools at height 102. Disable networking on the selected endpoint with Core's `setnetworkactive`. B must retain just the other peer.
2. B mines the return in block 103. With `--fork A`, C observes the change confirm. With `--fork C`, A observes the return confirm. B indexes both outputs in either case.
3. The isolated node mines two coinbase-only blocks on 102 using `generateblock` with an empty transaction list. Its pool retains the same payment. Reconnect that node and allow native P2P to deliver the branch with more cumulative work.
4. At 104, check that B and the previously online wallet report the displaced block with minus one confirmation. The competing node never accepted the original 103. All three must agree on the replacement branch and have the same transaction pending. B's explorer must drop the old block by hash and expose the new block by height.
5. Let B mine block 105. Compare the active receipt locations, change, fees, wallet balances, signed transaction digests and UTXO hashes. No manual resubmission or block invalidation is part of this procedure.

Run the following in the package root to replay the four new reports without a running daemon.

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifyReturn } from "./lab/verify-return.mjs";
  for (const mode of ["proc", "vm"]) {
    for (const peer of ["A", "C"]) {
      const name = "fork-" + peer.toLowerCase() + "-" + mode + ".json";
      verifyReturn(JSON.parse(readFileSync(name)), mode === "vm", peer);
    }
  }
'
```

Use `node lab/verify-return.mjs` for the archived fork results and the controls without a partition. The two endpoints observe the first confirmation in **separate trials**. Core's per-peer byte counters describe current sockets and reset on reconnection. Explorer block reads count only index refreshes, excluding the independent ledger checks.

### Restart the returning wallet after rollback

Run from an extracted Linux package on a trusted host using Node 24, Python 3 and disposable private regtest data. Choose unused report paths. Both schedules require `--fork A` so that the returning wallet C observes the confirmation and rollback before interruption. Omit `--recovery` for a connected sender control. For the three-guest topology use the [isolated VM tools](../lab/README-base.md).

```sh
python3 -B lab/spend.py bin/qbitd-p2p pending-proc.json --fork A --recovery pending
python3 -B lab/spend.py bin/qbitd-p2p confirmed-proc.json --fork A --recovery confirmed
python3 -B lab/spend.py bin/qbitd-p2p pending-vm.json --fork A --recovery pending --vm-tools "$VM_TOOLS"
python3 -B lab/spend.py bin/qbitd-p2p confirmed-vm.json --fork A --recovery confirmed --vm-tools "$VM_TOOLS"
```

The [fork exercise](#replace-the-block-confirming-a-return-payment) reaches 104 with C's 2.5 QBIT return back in the pool. The driver checks the original input and both outputs, verifies the ledger and reads its UTXO hash. This can flush chainstate. Only C's own disposable daemon receives SIGKILL. The guest, disk and supervisor survive. The recovery helper checks that there is no pool dump and removes a stale RPC cookie only after verifying its identity and confirming the child exited.

For the restarted daemon the only configured peer is a loopback listener that initially discards connections. In the virtual network it can later reach B only through the same mutually authenticated link. Core networking is disabled before loading the wallet. First observe the empty pool, the 7 QBIT input and the absence of both return outputs. Then load the encrypted wallet that signed the return. Check one increment of the pool sequence, the same signed transaction, the reserved input, pending change and zero forwarded connections. No unlock, manual resubmission or second backup restore is involved.

- With `pending`, B waits. C rejoins at 104 and B mines block 105 afterward.
- With `confirmed`, B mines 105 before C restarts. A must see that block while C is down. C first recovers its local pending transaction at 104, then receives a block after reconnecting.

The controller chooses which height to wait for. It supplies no block hash or transaction data to the restarting node. The final checks compare all three tips, UTXO hashes and transaction digests, both wallets and B's independent index. To replay new observations offline, run the following in the same package.

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifyCurrentSpend } from "./lab/verify-spend.mjs";
  for (const topology of ["proc", "vm"]) {
    for (const mode of ["pending", "confirmed"]) {
      const name = mode + "-" + topology + ".json";
      verifyCurrentSpend(JSON.parse(readFileSync(name)), topology === "vm", "A", mode);
    }
  }
'
```

Run `node lab/verify-return-resume.mjs` for saved reports and controls. This exercise concerns a local wallet transaction with intact wallet storage. It does not establish recovery of arbitrary peer transactions or survival of a disk failure.

### Interrupt the recovered wallet before reconnection

The first recovery above ends with a locked wallet and the original return in C's pool. Add `--twice` to terminate that daemon at this point and launch a third daemon against the same data. The loopback gate stays closed throughout both restarts. It records zero forwarded connections until the controller permits C to rejoin. B retains only its link to A.

Use a fresh directory for reports in the extracted Linux package. Set `VM_TOOLS` to the absolute path of the [isolated guest tools](../lab/README-base.md). The process cases can also run alone.

```sh
mkdir return-trials
run_returns() {
  topology=$1
  shift
  python3 -B lab/spend.py bin/qbitd-p2p "return-trials/single-$topology.json" \
    --fork A --recovery pending "$@" || return 1
  for mode in pending confirmed
  do
    python3 -B lab/spend.py bin/qbitd-p2p "return-trials/$mode-$topology.json" \
      --fork A --recovery "$mode" --twice "$@" || return 1
  done
}
run_returns proc
run_returns vm --vm-tools "$VM_TOOLS"
```

| Schedule | C daemon exits | When B mines 105 | Expected rejoin |
| --- | ---: | --- | --- |
| single | 1 | After reconnection | 104 with the return pending |
| pending | 2 | After reconnection | 104 with the return pending |
| confirmed | 2 | During the second outage | C receives 105 from B |

For each new daemon, Core 32.1 starts the empty pool at sequence 1. Loading the locked wallet advances it to 2. C checks the signed bytes, reserved input and change against the original return. After the second recovery and at final confirmation, C checks the entire two-entry wallet history against the transaction details. Exactly one send must spend 2.5 test QBIT plus a fee of 2,910 satoshis. The old block at 103 must stay off the active chain.

Replay the six new reports with Node 24 from the same package.

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifyCurrentTwiceTrials } from "./lab/verify-return-twice.mjs";
  verifyCurrentTwiceTrials(name => JSON.parse(readFileSync("return-trials/" + name + ".json")));
'
```

Use `node lab/verify-return-twice.mjs` to replay the archived results. These checks keep storage and the guest OS running. The ledger query before each interruption can flush chainstate.

### Recover a return when the miner loses its pool

Use the private Linux package and a fresh output directory. Set `VM_TOOLS`
to the absolute path of the [isolated guest tools](../lab/README-base.md).
These commands use disposable regtest wallets. The last two cases in each
topology allow a single retry if the miner's pool is still empty when B
checks again after the observation period.

```bash
mkdir relay-trials
run_relay_trials() {
  topology=$1
  shift
  for mode in control single double
  do
    case "$mode" in
      control) flags=(--twice) ;;
      single)  flags=(--empty-miner) ;;
      double)  flags=(--empty-miner --twice) ;;
    esac
    python3 -B lab/spend.py bin/qbitd-p2p "relay-trials/$mode-$topology.json" \
      --fork A --recovery pending "${flags[@]}" "$@" || return 1
  done
}
run_relay_trials proc
run_relay_trials vm --vm-tools "$VM_TOOLS"
```

Run the commands in Bash. For process-only observations omit the last line.
The control keeps B running through two C exits. In the single and double
cases C recovers its pending return while its gate is closed. A disables
networking. The controller checks B has zero connections before interrupting
its own inbound-only daemon. B restarts at 104 on its original port with
no wallet, no pool dump and no transaction in memory. Its explorer keeps
its index and attaches to the new RPC client.

Only C can now connect to B. B observes the same peer for at least 15 seconds
using a monotonic clock. Check the following events in the report.

| Event | Evidence |
| --- | --- |
| `observe-relay` | B records its pool, peer traffic and elapsed time. If the original signed transaction has arrived, C makes no announcement. |
| `recheck-relay` | After an empty observation, B checks its pool again on the same connection. A late arrival suppresses the retry. |
| `retry-return` | Only after two empty reads, C previews and requests one relay of its existing wallet payment. No signing or unlocking occurs. |
| `relay-received` and `relay-sent` | B and C independently check the signed bytes and the transaction counters on their sole connection. B's sequence must advance exactly once. |
| `restore-payer` and `remine` | A returns only after both checks. B confirms the original return at 105 and the three ledgers must agree. |

Core 32.1 loads unconfirmed wallet transactions using
`MEMPOOL_NO_BROADCAST` in `CWallet::postInitProcess`. The periodic resend
path uses separate scheduling and transaction age checks in
`src/wallet/wallet.cpp`. The short observation cannot predict eventual
delivery on that schedule. The experiment leaves Core's privacy behavior
and the normal wallet defaults unchanged.

Use `node lab/verify-return-relay.mjs` for the saved v0.12-dev.3 trials,
which predate the second check. Replay all six fresh reports with Node 24.

```sh
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { verifyCurrentRelayTrials } from "./lab/verify-return-relay.mjs";
  verifyCurrentRelayTrials(name => JSON.parse(readFileSync("relay-trials/" + name + ".json")));
'
```

### Check a return that arrives just before the retry decision

In v0.12-dev.4, B restarts with an empty pool in **all three cases**.
The single and double trials interrupt C once and twice respectively.
After B's empty 15-second observation, `--late-relay` asks C to announce the
original transaction once (`release-return`). B waits for it on the same
connection and records `recheck-late` with `retrySuppressed: true`. The
control interrupts C twice and leaves the pool empty through `recheck-relay`
so C must issue one retry.

From the private Linux package root, set `VM_TOOLS` as above and run in
Bash. Use a fresh directory for each set of six reports.

```bash
(
  set -eu
  mkdir late-trials
  run_late_trials() {
    local topology=$1
    shift
    local flags=(--fork A --recovery pending --empty-miner "$@")
    python3 -B lab/spend.py bin/qbitd-p2p "late-trials/single-$topology.json" \
      "${flags[@]}" --late-relay
    python3 -B lab/spend.py bin/qbitd-p2p "late-trials/double-$topology.json" \
      "${flags[@]}" --late-relay --twice
    python3 -B lab/spend.py bin/qbitd-p2p "late-trials/control-$topology.json" \
      "${flags[@]}" --twice
  }
  run_late_trials proc
  run_late_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyCurrentLateTrials } from "./lab/verify-return-late.mjs";
    verifyCurrentLateTrials(name => JSON.parse(readFileSync("late-trials/" + name + ".json")));
  '
)
```

The verifier requires one wallet send per trial, matching transaction bytes
at both ends and one settlement at height 105. A spontaneous arrival cannot
stand in for the controlled release or the retry. To replay the archived
reports without starting nodes, run `node lab/verify-return-late.mjs`.

### Verify delivery after a missing send reply

The v0.12-dev.5 lab separates acceptance by C's daemon, receipt at miner B
and confirmation in a block. The sender's RPC adapter deliberately drops
one successful result. It checks the daemon's returned transaction ID first.
An unexpected ID or a real RPC failure stops the trial. The sender cannot
use the missing response as permission for another submission.

As in the previous exercise, A remains offline while B restarts at 104 with
an empty pool. B checks for an automatic arrival over at least 15 seconds
and rechecks its original peer immediately before the retry. An early
arrival cannot count as a lost reply trial.

| Event | Required observation |
| --- | --- |
| `retry-without-reply` | C pauses forwarding to B on the established connection. Its locked wallet requests one relay of the original payment. The adapter withholds the result and reports delivery as unknown. |
| `receipt-pending` | B sees no transaction, zero received transaction bytes and pool sequence 1 on the same link. |
| `resume-return` | C resumes forwarding on the original socket with no additional call. Delivery remains unknown. |
| `relay-received` | B verifies the transaction ID, signed digest, sequence 2 and 5,428 transaction message bytes. |
| `relay-sent` | C independently reports matching bytes and one send. A may now reconnect and B may mine. |

A missing or inconsistent receipt ends the run before the payer can return
or the miner can confirm the transaction. This exercise covers a live
controller and a deliberately withheld reply. It does not simulate a host
failure or persist a send allowance across controller restarts.

Run from the extracted Linux package root with Bash, Node 24 and the
private `VM_TOOLS` directory described above. Use a fresh output directory.
The control interrupts C twice and allows the normal retry reply through.

```bash
(
  set -eu
  mkdir reply-trials
  run_reply_trials() {
    local topology=$1
    shift
    local flags=(--fork A --recovery pending --empty-miner "$@")
    python3 -B lab/spend.py bin/qbitd-p2p "reply-trials/single-$topology.json" \
      "${flags[@]}" --lost-reply
    python3 -B lab/spend.py bin/qbitd-p2p "reply-trials/double-$topology.json" \
      "${flags[@]}" --lost-reply --twice
    python3 -B lab/spend.py bin/qbitd-p2p "reply-trials/control-$topology.json" \
      "${flags[@]}" --twice
  }
  run_reply_trials proc
  run_reply_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyCurrentReplyTrials } from "./lab/verify-return-reply.mjs";
    verifyCurrentReplyTrials(name => JSON.parse(readFileSync("reply-trials/" + name + ".json")));
  '
)
```

To verify the archived runs without
starting a node or a guest, run `node lab/verify-return-reply.mjs`.

### Recover a receipt after a disconnect

The v0.12-dev.6 lab interrupts the peer link **after B receives the
transaction**. C still has no local send reply. A is offline. The controller
knows that B has a pending transaction and has seen the expected byte count.
Those observations alone cannot identify a payment. The lab waits for an
independent read of the signed transaction after reconnection.

| Event | What the controller checks |
| --- | --- |
| `receipt-interrupted` and `relay-sent` | B sees 5,428 transaction bytes on its original socket. C records one call and reports matching bytes. |
| `return-disconnected` and `miner-unlinked` | C disables networking. Both peers observe zero connections. B remains network active and the transaction stays pending at 104. |
| `return-reconnected` | C reconnects to B on a fresh socket. The wallet is locked and its send count remains one. Delivery is still unknown. |
| `receipt-recovered` | B reads the transaction ID and signed digest from its pool. The pool sequence is 2. Neither new socket has transferred a transaction. |
| `restore-payer` and `remine` | Only a matching receipt allows A to rejoin and B to mine the original return at 105. |

Each daemon checks its own Core peer ID before and after the interruption.
The ID must increase and stay stable throughout the new pool read. The
VM exercises also require the original mutually authenticated peer identities.
No daemon restarts during this final disconnect. Loss of the transaction
before B accepts it is a separate case.

From the extracted Linux package, use Bash and a fresh output directory.
Set `VM_TOOLS` to the isolated guest tools described above. The control
withholds the reply and keeps the existing connection.

```bash
(
  set -eu
  mkdir reconnect-trials
  run_reconnect_trials() {
    local topology=$1
    shift
    local flags=(--fork A --recovery pending --empty-miner --lost-reply "$@")
    python3 -B lab/spend.py bin/qbitd-p2p "reconnect-trials/single-$topology.json" \
      "${flags[@]}" --reconnect-reply
    python3 -B lab/spend.py bin/qbitd-p2p "reconnect-trials/double-$topology.json" \
      "${flags[@]}" --twice --reconnect-reply
    python3 -B lab/spend.py bin/qbitd-p2p "reconnect-trials/control-$topology.json" \
      "${flags[@]}" --twice
  }
  run_reconnect_trials proc
  run_reconnect_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyCurrentReconnectTrials } from "./lab/verify-return-reconnect.mjs";
    verifyCurrentReconnectTrials(name => JSON.parse(readFileSync("reconnect-trials/" + name + ".json")));
  '
)
```

Run `node lab/verify-return-reconnect.mjs` for offline verification of the
archived records.

### Disconnect before delivery

In v0.12-dev.7, `--drop-before-delivery` replaces the final disconnect
scenario above. C has recovered the pending return from a locked wallet.
A remains isolated. B has restarted with no wallet and no saved pool.
B observes its sole peer for at least 15 seconds and checks again. Only
an empty pool permits C's first retry.

1. C pauses forwarding. The test adapter withholds a successful local
   reply. B checks its empty pool on the original connection. Both sides
   check that no transaction message crossed the link.
2. C disables networking and discards the paused stream. Both peers see
   zero connections. B retains an empty pool at sequence 1.
3. C reconnects. Both peers require a higher local peer ID. B watches
   that connection for at least another 15 seconds and rechecks the pool.
   C still holds the original signed transaction at sequence 2. A change
   of peer fails the check. Since dev.8 an exact receipt on that peer
   at the final recheck cancels the retry, even with fallback enabled.
4. If B is still empty, the default behavior is for C to check that
   the transaction has not been sent. All three nodes then stop at 104.
   With `--reannounce-on-empty`, C previews the
   same payment and checks its signed digest, peer and traffic again
   before one further submission. B must independently verify the original
   bytes before A can rejoin and B can mine at 105.

Use the full flag names. The controller rejects abbreviated options,
combining both disconnect scenarios, or requesting a second announcement
without the pre-delivery fault. An empty pool is a point-in-time observation.
A new arrival could race the last check. The send count lives in memory.
This procedure leaves daemon defaults unchanged and does not cover a
controller restart or a natural RPC failure.

Run these commands from an extracted Linux package using Bash and a new
output directory. The VM run needs the isolated tools described above.

```bash
(
  set -eu
  mkdir drop-trials
  run_drop_trials() {
    local topology=$1
    shift
    local flags=(--fork A --recovery pending --empty-miner --lost-reply --drop-before-delivery "$@")
    python3 -B lab/spend.py bin/qbitd-p2p "drop-trials/single-$topology.json" \
      "${flags[@]}" --reannounce-on-empty
    python3 -B lab/spend.py bin/qbitd-p2p "drop-trials/double-$topology.json" \
      "${flags[@]}" --twice --reannounce-on-empty
    python3 -B lab/spend.py bin/qbitd-p2p "drop-trials/control-$topology.json" \
      "${flags[@]}" --twice
  }
  run_drop_trials proc
  run_drop_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyCurrentDropTrials } from "./lab/verify-return-drop.mjs";
    verifyCurrentDropTrials(name => JSON.parse(readFileSync("drop-trials/" + name + ".json")));
  '
)
```

To check the saved trials offline,
run `node lab/verify-return-drop.mjs`.

### Late payment on a replacement connection

Use `--defer-until-recheck` with all the flags below to exercise the
decision between an empty observation and the final check. The lab
enables the fallback explicitly so that an unwanted second submission
would fail the trial. The original offline build remains offline.

1. With A isolated, B observes an empty pool for at least 15 seconds
   and checks again. C previews and reserves the first retry while its
   wallet stays locked. The adapter defers the call to Core. Both sides
   disconnect and confirm that the original link carried no transaction.
2. B observes the new peer for at least another 15 seconds. The pool
   must still be empty. C checks the wallet, fee, signed bytes and new
   peer again, then submits once. The adapter withholds the successful
   local reply. Delivery remains unknown to the controller.
3. Only the injected trial waits for B's pool to change before the final
   check. B requires the original ID and signed digest at pool sequence 2
   and 5,428 incoming transaction message bytes on that same peer. A
   matching receipt suppresses the fallback. A timeout or mismatch
   fails the trial. The controller checks both ends before A rejoins.
4. In the control, C submits before the cut and loses the reply.
   B still has no payment at the final check. C uses the explicit
   fallback once. Both paths require one transfer and one confirmation
   on the active chain at height 105, with unchanged fees and change.

The adapter delays a request before dispatch. It never moves packets
between connections. This exercise does not measure Core's periodic
rebroadcast. The final read and fallback call are separate operations.
The lab does not cover a payment arriving after that read.

Run from an extracted Linux package with Bash and the isolated VM tools.
Use a new directory for every set of trials.

```bash
(
  set -eu
  mkdir arrival-trials
  run_arrival_trials() {
    local topology=$1
    shift
    local flags=(--fork A --recovery pending --empty-miner --lost-reply
                 --drop-before-delivery --reannounce-on-empty "$@")
    python3 -B lab/spend.py bin/qbitd-p2p "arrival-trials/single-$topology.json" \
      "${flags[@]}" --defer-until-recheck
    python3 -B lab/spend.py bin/qbitd-p2p "arrival-trials/double-$topology.json" \
      "${flags[@]}" --twice --defer-until-recheck
    python3 -B lab/spend.py bin/qbitd-p2p "arrival-trials/control-$topology.json" \
      "${flags[@]}" --twice
  }
  run_arrival_trials proc
  run_arrival_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyCurrentArrivalTrials } from "./lab/verify-return-arrival.mjs";
    verifyCurrentArrivalTrials(name => JSON.parse(readFileSync("arrival-trials/" + name + ".json")));
  '
)
```

Run `node lab/verify-return-arrival.mjs` to check the
saved trials offline.

### Payment after the last empty check

Use `--defer-past-recheck` to let the original payment reach the wire
after B's last empty read and before C's fallback. The option requires
an explicitly enabled fallback. Choose only one delay option per run.

1. A stays isolated. C reserves the original payment while its wallet
   stays locked. B watches its sole link for at least 15 seconds. After
   a disconnect B watches the new link for another 15 seconds and checks
   again. The pool must still be empty at sequence 1 with no transaction
   traffic.
2. C releases the first request. The adapter withholds Core's successful
   local reply. Only the injected trial waits for outbound transaction
   traffic before entering the ordinary fallback check.
3. Just before the send RPC, C reads the same peer's counters on either
   side of checking the signed payment in its own pool. Zero outgoing
   bytes at both reads permits the ordinary opt-in fallback. A change
   to 5,428 bytes or an existing 5,428-byte transfer cancels it. Missing
   traffic in the injected case, a change of peer, a decreasing count,
   unexpected incoming data or a changed payment stops the trial.
4. C still reports delivery as unknown. B must independently match the
   transaction ID, digest and incoming byte count. A rejoins only when
   both ends agree. B mines the original payment again and all three
   nodes check the active ledger.

The byte count applies to this fixed test payment on a dedicated link.
It cannot identify a payment on a general-purpose peer. The final peer
query and native send are separate operations. The exercise provides
no atomic delivery guarantee and does not cover a controller crash.

Run from an extracted Linux package using Bash, Node 24 and the isolated
VM tools. Each output path must be new. The third trial in each set omits
the delay so that a genuinely empty link exercises the fallback.

```bash
(
  set -eu
  mkdir race-trials
  run_race_trials() {
    local topology=$1
    shift
    local flags=(--fork A --recovery pending --empty-miner --lost-reply
                 --drop-before-delivery --reannounce-on-empty "$@")
    python3 -B lab/spend.py bin/qbitd-p2p "race-trials/single-$topology.json" \
      "${flags[@]}" --defer-past-recheck
    python3 -B lab/spend.py bin/qbitd-p2p "race-trials/double-$topology.json" \
      "${flags[@]}" --twice --defer-past-recheck
    python3 -B lab/spend.py bin/qbitd-p2p "race-trials/control-$topology.json" \
      "${flags[@]}" --twice
  }
  run_race_trials proc
  run_race_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyRaceTrials } from "./lab/verify-return-race.mjs";
    verifyRaceTrials(name => JSON.parse(readFileSync("race-trials/" + name + ".json")));
  '
)
```

Run `node lab/verify-return-race.mjs` to check the
saved trials offline.

### Private startup check

Run `node lab/check-startup.mjs bin/qbitd-p2p` from the extracted Linux
package. It verifies the private daemon's digest, reserves a loopback
listener and requires a launch to exit before readiness. It then releases
the listener and launches the same daemon on the same port with a fresh
regtest directory. This launch must have zero peers, height zero and a
clean shutdown.

A failed spend guest launch now records the phase, a fixed error category,
the child's exit code and signal when known, and whether the launcher
requested shutdown. The observer follows the expected executable within
the current asynchronous launch. The diagnostic omits raw errors, paths
and credentials. An early exit alone cannot establish that a port was
occupied. The cause of the dev.8 startup failure remains unknown.

### Restart the payment controller

The [supervisor](../lab/controller_trial.py) keeps the three native nodes
and their command pipes alive while it replaces the
[payment controller](../lab/payment_controller.py). This exercise targets
one failure window in the [missing reply trial](#verify-delivery-after-a-missing-send-reply).
The payment has reached C's local RPC server. The outbound peer stream
is still paused and the controller has received no answer.

1. The controller writes an intent in a private temporary directory.
   The file has mode `0600` and contains only the format version, transaction
   ID, SHA-256 digest of the signed bytes and state `unknown`. It syncs
   the file and directory before requesting one explicit announcement.
   An existing intent prevents a second dispatch.
2. The supervisor checks that C submitted the original transaction once.
   It sends `SIGKILL` to the controller, waits for its exit and checks
   that the journal bytes have survived unchanged. A fresh interpreter
   opens the file. The supervisor forwards an action only when the new
   controller and the existing spend exercise agree on the node and action.
3. The new controller queries B before touching the paused connection.
   The miner must still have an empty pool. In the two delivery cases,
   C resumes the stream. B must observe the matching ID and digest at
   pool sequence 2. Both sides must agree on one transfer of 5,428 bytes.
   Only then does the controller atomically replace the intent with
   state `received`. This records peer receipt. Confirmation requires
   B to mine the transaction again and all three nodes to agree at 105.
4. In the control, C discards the paused stream. B observes a replacement
   peer for at least 15 seconds and checks its pool again. If still empty,
   the controller leaves the intent unchanged. A stays isolated and the
   run stops at height 104.

Use Python 3.11+, Node 24 and the pinned daemon in the Linux x86-64
package. The VM runs also require the [isolated VM tools](../lab/README-base.md)
and an absolute `VM_TOOLS` path. Run from the package root with Bash.
Each trial needs a fresh output path.

```bash
(
  set -eu
  umask 077
  mkdir controller-trials
  run_controller_trials() {
    local topology=$1 mode
    shift
    for mode in single double control; do
      python3 -B lab/controller_trial.py bin/qbitd-p2p \
        "controller-trials/$mode-$topology.json" --mode "$mode" "$@"
    done
  }
  run_controller_trials proc
  run_controller_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyCurrentControllerTrials } from "./lab/verify-return-controller.mjs";
    verifyCurrentControllerTrials(name => JSON.parse(readFileSync("controller-trials/" + name + ".json")));
  '
)
```

The modes `single` and `double` count earlier interruptions of C's
daemon. The control uses two. Each trial kills one payment controller.
The wallet stays locked during recovery. All journals are disposable.
The test covers a trusted supervisor and a single payment on a dedicated
link. It leaves open a host reboot, an already populated miner pool at
restart, and recovery on busy links. Run `node lab/verify-return-controller.mjs`
to verify the saved observations offline.

### Lose the miner reply

The optional `--interrupt-receipt` fault adds a second process exit
to the [payment controller trial](#restart-the-payment-controller).
Use the same Linux package, pinned daemon and private VM tools.

1. The original controller dies after submitting the return. The first
   recovery verifies that miner B still has an empty pool. Wallet C
   either resumes the paused stream or discards it and reconnects.
2. After the stream resumes, B waits for the transaction and reads
   the signed bytes. In the control, B observes an empty replacement
   connection for at least 15 seconds. In both cases the supervisor
   terminates the recovery process with `SIGKILL` before returning B's
   answer and checks that the unknown journal is unchanged.
3. A new inspector opens that journal. It receives no scenario label,
   earlier reply or expected result. It always issues `B.recheck-relay`
   first. B samples the pinned connection and its own pool. A matching
   transaction at sequence 2 requires a second read of B's receipt and
   C's matching traffic counters. An empty pool at sequence 1 requires
   another empty check and C's locked wallet with no outgoing transaction
   bytes on the new link. The inspector cannot issue a send.
4. B can mine the return again only after the inspector records receipt.
   The control exits at 104 with delivery unknown. A changed payment,
   link, tip or observation stops this controlled experiment.

Run both topologies from the package root. The two successful scenarios
interrupt C's daemon once or twice before the controller failures.
The control interrupts C twice.

```bash
(
  set -eu
  umask 077
  mkdir recheck-trials
  run_recheck_trials() {
    local topology=$1 mode
    shift
    for mode in single double control; do
      python3 -B lab/controller_trial.py bin/qbitd-p2p \
        "recheck-trials/$mode-$topology.json" --mode "$mode" --interrupt-receipt "$@"
    done
  }
  run_recheck_trials proc
  run_recheck_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyCurrentRecheckTrials } from "./lab/verify-return-recheck.mjs";
    verifyCurrentRecheckTrials(name => JSON.parse(readFileSync("recheck-trials/" + name + ".json")));
  '
)
```

In each report, `controller.restart.resumeIndex` points to the first
command of the inspector in the zero-based list of recovery commands.
The raw events also contain a pool check before the original submission.
The [offline verifier](../lab/verify-return-recheck.mjs) checks both
positions and requires a new read after the interruption. Run
`node lab/verify-return-recheck.mjs` for the archived trials.

This trial assumes a trusted supervisor, a dedicated connection and an
unchanged chain during both reads. The supervisor keeps a copy of the
discarded observation for comparison. The inspector sees only the fresh
read. A transition from pending to mined between those reads remains
outside this test.

### Mine during controller downtime

Use `--settle` in place of `--interrupt-receipt` to let B mine while
both payment controllers are down. The trusted supervisor keeps the
nodes running. It withholds B's first observation and waits for the
reader to exit. It checks the unknown journal before each subsequent
step and cannot request a second submission.

In the delivery trials, the supervisor checks the relay counters,
reconnects A and lets B mine. A must observe the new block. The new
inspector starts with just the journal and its pipes. It asks for
`lookup-return` at B and C. The supervisor maps each request to the
native read for the current exercise step. B reconstructs the signed
transaction from its active block and checks both outputs against its
index. C independently checks its own chain and locked wallet. The
inspector checks the original transaction ID and signed digest, rejects
the displaced block, and requires matching branches, tips and UTXO
hashes before storing `confirmed`, `height` and `blockHash`.

The control discards the paused connection before delivery. B checks
the empty replacement link, and C verifies that the original payment
is still pending. The inspector leaves the journal unchanged. Neither
an empty pool nor an interrupted request authorizes another send.

Use fresh paths and the same isolated environment as above.

```bash
(
  set -eu
  umask 077
  mkdir settlement-trials
  run_settlement_trials() {
    local topology=$1 mode
    shift
    for mode in single double control; do
      python3 -B lab/controller_trial.py bin/qbitd-p2p \
        "settlement-trials/$mode-$topology.json" --mode "$mode" --settle "$@"
    done
  }
  run_settlement_trials proc
  run_settlement_trials vm --vm-tools "$VM_TOOLS"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifySettledTrials } from "./lab/verify-return-settled.mjs";
    verifySettledTrials(name => JSON.parse(readFileSync("settlement-trials/" + name + ".json")));
  '
)
```

Run `node lab/verify-return-settled.mjs` to check the
saved trials offline. The
`resume.eventIndex` field identifies the first fresh miner read in the
full trace. The `restart.resumeIndex` field counts controller commands
only. The test assumes a stable tip during the two final reads. It
does not handle a later reorganization of a recorded confirmation.

### Revoke a displaced confirmation

This separate experiment follows a fresh signed return through a natural
fork. It uses the same version 1 journal format as the settlement trial.
The three native nodes start on one private regtest chain. At height 102
all three have seen C's return. A or C disconnects and builds a competing
branch while B mines the return for the remaining wallet.

| Height | What the miner and the online wallet see | Durable journal |
| --- | --- | --- |
| 103 | Both outputs are confirmed in B's block | Original identity, confirmed, height and block hash |
| 104 | The old block is detached and both outputs are pending | Original identity and pending state only |
| 105 | B includes the same return on the replacement branch | Original identity, confirmed, new height and block hash |

For each row the supervisor collects the two observations before starting
a fresh observer with an empty environment and private pipes. It answers
two lookups in miner-first order. Each reply comes from the current stage.
The supervisor never forwards a worker command to a daemon. The observer
checks the two chain tips, work, branch, UTXO hash, payment identity,
indexed outputs and locked wallet balances. At 104, both reports must
identify the journal's exact block as the orphan.

The observer locks its private directory and rechecks the input journal
before replacing it. It syncs the file and directory before reporting the
rollback checkpoint. The supervisor kills it at that checkpoint, checks
the pending record again and lets B mine. The final observer reads only
that pending record and the new pair of observations.

From the Linux archive root, set `VM_TOOLS` to the prepared
[private VM tools directory](../lab/README-base.md). Use a fresh output
directory and Python 3.11 or newer.

```bash
(
  set -eu
  umask 077
  mkdir rollback-trials
  for fork in A C; do
    python3 -B lab/rollback_trial.py bin/qbitd-p2p \
      "rollback-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/rollback_trial.py bin/qbitd-p2p \
      "rollback-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyRollbackTrials } from "./lab/verify-return-rollback.mjs";
    verifyRollbackTrials(name => JSON.parse(readFileSync("rollback-trials/" + name + ".json")));
  '
)
```

To run only the process pair, omit the VM command and pass `"-proc"` as
the second argument to `verifyRollbackTrials`. Use
`node lab/verify-return-rollback.mjs` for offline replay.
The fixed heights, work values and amounts apply only to this scenario.
The supervisor stays alive and the tip stays stable during each pair of
reads. The pending record deliberately retains no branch history. The
supervisor and replay verifier check continuity between stages.

### Change the tip between reads

The [mixed-read trial](../lab/mixed_trial.py) starts with the same
payment and fork as the preceding experiment. This time an observer is
already waiting for the wallet when the other node starts mining the
competing branch. The supervisor passes the miner's answer through a pipe
and waits for the wallet lookup request **before** allowing the fork.
After reconnection, it asks the wallet on B's original branch for a new
observation. Either A or C can serve as that wallet.

| Observer | Miner B | Connected wallet | Decision |
| --- | --- | --- | --- |
| First | Confirmed at 103 | Pending at 104 | Keep the unknown intent unchanged |
| Retry | Pending at 104 | Pending at 104 | Record pending with no block reference |
| Final | Confirmed at 105 | Confirmed at 105 | Record the new block and height |

The [reader](../lab/mixed_controller.py) checks the original transaction,
both indexed outputs, the credit block, branch work, detached hash and
locked wallet balances. Only a verified transition from the first block
to the expected competing branch requests a retry. A bad reply stops
the worker. The supervisor checks the journal bytes, inode and change time
before starting the retry. The new interpreter receives the old block hash
and its parent over a private pipe. It opens the original journal and
requests two new observations. The ordinary three-node ledger audits
remain in the trace alongside the extra wallet reads.

From the source root, use Node 24, Python 3.11+ on Linux and the guarded
`qbitd-p2p` from [the private build](#build-offline). Set `QBIT_P2P` to
its absolute path and `VM_TOOLS` to the [VM tools directory](../lab/README-base.md).
The runner checks the executable against the recorded guard digest.

```bash
(
  set -eu
  umask 077
  mkdir mixed-trials
  for fork in A C; do
    python3 -B lab/mixed_trial.py "$QBIT_P2P" \
      "mixed-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/mixed_trial.py "$QBIT_P2P" \
      "mixed-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyMixedTrials } from "./lab/verify-return-mixed.mjs";
    verifyMixedTrials(name => JSON.parse(readFileSync("mixed-trials/" + name + ".json")));
  '
)
```

For a process-only run, omit the VM command and pass `"-proc"` as the
second argument of `verifyMixedTrials`. Run `node lab/verify-return-mixed.mjs`
to check the saved trials without
starting nodes. Each pair of zero-based indices in `controller.steps`
identifies the actual responses delivered to one observer. Exit code 75
requests the single retry. The pipes carry public transaction details
and ledger observations. The supervisor stays live and controls when mining
resumes. General recovery from repeated tip changes remains untested.

### Stop after a second tip change

The [bounded read trial](../lab/bounded_trial.py) exercises a reorganization
followed by a normal block extension. The observer has one automatic retry.
If the chain advances again, it exits without writing a decision or sending
a payment. The supervisor starts a separate reconciliation after the new
block arrives.

| Read pair | B's index | Connected wallet | Result |
| --- | --- | --- | --- |
| First | Confirmed at 103 | Pending at 104 | Exit 75, retry once |
| Retry | Pending at 104 | Confirmed at 105 | Exit 76, defer and stop |
| New reconciliation | Confirmed at 105 | Confirmed at 105 | Exit 0, record block 105 |

The supervisor waits for a wallet lookup request before each change.
First A or C reconnects with a higher-work branch. Then B mines the
original return while the retry is waiting. The first two processes
must leave the journal bytes, inode and change time intact. The last
two workers receive the four header references from the replacement
branch at 104. Each reads the signed identity from the journal and
obtains its own miner and wallet replies. Neither receives the expected
block 105 hash. The [reader](../lab/bounded_controller.py) checks both
outputs, wallet accounting, active chain, work and UTXO agreement.

Use the same Linux environment, guarded `QBIT_P2P` executable and
`VM_TOOLS` directory as the [single-change trial](#change-the-tip-between-reads).
Use a new output directory for each run.

```bash
(
  set -eu
  umask 077
  mkdir bounded-trials
  for fork in A C; do
    python3 -B lab/bounded_trial.py "$QBIT_P2P" \
      "bounded-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/bounded_trial.py "$QBIT_P2P" \
      "bounded-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyBoundedTrials } from "./lab/verify-return-bounded.mjs";
    verifyBoundedTrials(name => JSON.parse(readFileSync("bounded-trials/" + name + ".json")));
  '
)
```

For loopback only, omit the VM command and pass `"-proc"` as the
second argument to `verifyBoundedTrials`. To check the stored evidence
without starting nodes, run `node lab/verify-return-bounded.mjs`.
This procedure assumes a live host supervisor, a known replacement
branch and a stable tip during the final pair.

### Restart an interrupted payment check

The [interruption trial](../lab/interrupted_trial.py) extends the
[single retry](#stop-after-a-second-tip-change). The observer has
deferred its decision after two inconsistent reads. The same signed
return has now been mined on the replacement branch at height 105.

1. Start a new observer. Deliver B's index report and wait for the
   observer's explicit request to the online wallet. Hold the wallet
   reply in the supervisor.
2. Kill the observer with SIGKILL. Require the matching exit status,
   no additional output and an unchanged journal, including its inode
   and change time. Close both pipes and discard the reply.
3. Start a separate interpreter with new pipes. It receives the same
   replacement branch references through 104 and reads the signed
   payment identity from disk. Require new queries to B and the wallet.
4. Check the block, transaction, change, balances and UTXO set. B's
   [index](../lab/spend-index.mjs) refreshes the chain and pool twice
   across the two observers. It reads one new block before the fault
   and no additional blocks after the restart. Only the fresh pair
   can advance the journal to confirmed. Neither observer can submit
   a payment.

Use Bash, Node 24, Python 3.11 or newer and the same guarded
`QBIT_P2P` binary and `VM_TOOLS` as the previous trial. Each VM run
uses three Linux guests on a private socketpair network with mutual
TLS. Keep the data and temporary keys private.

```bash
(
  set -eu
  umask 077
  mkdir interrupted-trials
  for fork in A C; do
    python3 -B lab/interrupted_trial.py "$QBIT_P2P" \
      "interrupted-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/interrupted_trial.py "$QBIT_P2P" \
      "interrupted-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyInterruptedTrials } from "./lab/verify-return-interrupted.mjs";
    verifyInterruptedTrials(name => JSON.parse(readFileSync("interrupted-trials/" + name + ".json")));
  '
)
```

For loopback only, omit the VM command and pass `"-proc"` as the
second argument to `verifyInterruptedTrials`. For offline checks use
`node lab/verify-return-interrupted.mjs`. The trial assumes a live
supervisor, a stable final tip and a surviving miner index. See the
event positions and limits.

## Restart the payment supervisor

This test separates the [payment supervisor](../lab/payment_supervisor.py)
from the [harness](../lab/supervisor_trial.py) that runs the private nodes.
It covers the interval between receiving the miner's response and
receiving the wallet's response. All heights, amounts and expected
connection counts belong to this fixed private scenario.

1. The supervisor saves a signed return's transaction ID and digest in
   an owner-only journal. The initial read spans a reorganization at
   heights 103 and 104. The retry spans an extension to 105. Both
   workers exit before the supervisor starts its own check.
2. B returns the block at 105. The harness withholds the wallet reply,
   kills the supervisor with SIGKILL and closes both pipes. It checks
   the unresolved journal's bytes, metadata and file identity.
3. In recovery mode the new interpreter gets the wallet role and path.
   Before receiving input it must report the journal digest and request
   B's view. The harness checks the original journal independently and
   passes no branch references or cached responses.
4. B refreshes the chain and pool at the unchanged tip without reading
   block 105 again. The locked wallet must agree on the active branch,
   payment, change and UTXO set. The supervisor checks balances, then
   locks the directory, rereads the intent and atomically replaces it.
   It syncs the file and directory before reporting confirmation.

Use the same guarded `QBIT_P2P` build, `VM_TOOLS` and Bash environment
as above. Each guest run uses three Linux guests on one host with
mutual TLS over an isolated network. Use fresh private directories.

```bash
(
  set -eu
  umask 077
  mkdir supervisor-trials
  for fork in A C; do
    python3 -B lab/supervisor_trial.py "$QBIT_P2P" \
      "supervisor-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/supervisor_trial.py "$QBIT_P2P" \
      "supervisor-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifySupervisorTrials } from "./lab/verify-return-supervisor.mjs";
    verifySupervisorTrials(name => JSON.parse(readFileSync("supervisor-trials/" + name + ".json")));
  '
)
```

For loopback only, omit the VM command and use `"-proc"` as the
second argument to `verifySupervisorTrials`. For an offline replay of
the recorded runs, use
`node lab/verify-return-supervisor.mjs`. The harness retains the original
journal metadata for comparison. The miner's index and all three nodes
survive the supervisor fault. Recovery after the journal has already
recorded a confirmation is outside this exercise.

## Recover a lost confirmation reply

The [harness](../lab/ack_trial.py) repeats the supervisor interruption
above, then interrupts the replacement at a second point. The transaction
has already been mined. Only the local confirmation reply is lost.

1. Obtain fresh observations from B and the locked wallet at height 105.
   The [recovery process](../lab/payment_ack.py) takes a directory lock,
   checks the unresolved intent, syncs the new record, atomically replaces
   the journal and syncs its directory.
2. With `--pause-after-sync`, the writer sends itself SIGSTOP after the
   write completes. The harness observes the stop through `waitid`, checks
   for an empty reply pipe and verifies the published record. It sends
   SIGKILL and requires the corresponding exit status and an empty pipe.
3. Start another interpreter with the wallet role and journal path. It
   reports the saved digest before receiving any input and requests fresh
   observations. Even if both nodes agree, a different block hash from the
   saved one prevents acknowledgement. No recovery process can submit a
   transaction.
4. On agreement the process rereads the confirmation under a shared lock
   and replies. The harness compares the file identity, change time,
   permissions and digest before and after recovery. The miner refreshes
   its tip and pool on each lookup without fetching block 105 again.

Use Linux, Bash, Node 24 and Python 3.11 or later with the same guarded
`QBIT_P2P` and isolated `VM_TOOLS` as above. The stop flag is for the
supervised fault trial only. Run in an empty private output directory.

```bash
(
  set -eu
  umask 077
  mkdir ack-trials
  for fork in A C; do
    python3 -B lab/ack_trial.py "$QBIT_P2P" \
      "ack-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/ack_trial.py "$QBIT_P2P" \
      "ack-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyAckTrials } from "./lab/verify-return-ack.mjs";
    verifyAckTrials(name => JSON.parse(readFileSync("ack-trials/" + name + ".json")));
  '
)
```

For loopback only, omit the VM command and pass `"-proc"` as the
second argument to `verifyAckTrials`. To check the archived trials,
run `node lab/verify-return-ack.mjs`. See the [event sequence and
limitations](../evidence/v0.12-dev.18/README.md). A failed directory
sync can leave a visible replacement with uncertain durability. The
test treats a sync error as a failure and withholds acknowledgement.

## Recover one payment concurrently

The [harness](../lab/concurrent_trial.py) withholds the first wallet reply
after the competing branch has won and B has mined the signed return at
105. It kills the original supervisor. Two replacement processes then
read the same unresolved intent in a private local directory.

1. Each [worker](../lab/payment_concurrent.py) opens the journal, reports
   its digest and requests fresh miner and wallet observations. The harness
   holds both wallet answers until the two requests are outstanding.
2. The harness locks the directory and delivers both answers. Each worker
   must report a busy lock after validating its own observations. Both
   processes must still be alive with an unchanged journal. The harness
   then releases the lock. The workers have a ten-second wait limit.
3. Under the exclusive lock, a worker compares the current intent and its
   file identity with the original snapshot. If unchanged, it syncs a new
   file, atomically replaces the intent, then syncs the directory. The
   second worker accepts only an atomic replacement with exactly the
   confirmation it independently observed. It syncs the directory again
   without rewriting the file.
4. Both workers reread the saved confirmation before unlocking. The
   harness requires one `published` and one `reused` receipt in either
   order. It compares both digests and file identities with the final
   journal. The archived record keeps the comparison result and omits
   host-specific inode numbers.

Use the guarded `QBIT_P2P` build and `VM_TOOLS` from the prior trial.
Use Bash, Python 3.11 or newer and Node 24 on Linux. The two workers
share a local filesystem with advisory directory locking. Each guest run
uses three isolated Linux guests on one host and mutual TLS.

```bash
(
  set -eu
  umask 077
  mkdir concurrent-trials
  for fork in A C; do
    python3 -B lab/concurrent_trial.py "$QBIT_P2P" \
      "concurrent-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/concurrent_trial.py "$QBIT_P2P" \
      "concurrent-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyConcurrentTrials } from "./lab/verify-return-concurrent.mjs";
    verifyConcurrentTrials(name => JSON.parse(readFileSync("concurrent-trials/" + name + ".json")));
  '
)
```

For loopback only, omit the VM command and pass `"-proc"` as the second
argument to `verifyConcurrentTrials`. To check the archived runs offline,
use `node lab/verify-return-concurrent.mjs`. See event order and limits.
The harness keeps the private chain stable at 105 during recovery. The
trial assumes cooperating writers on a single host.

## Interrupt the confirmation writer

Add `--takeover` to the [concurrent trial](#recover-one-payment-concurrently)
to test a crash after the confirmation becomes visible and before its
directory entry is synced. The ordinary trial still expects two successes.
Only the fault injection trial uses the worker's stop flag.

1. The first contender to acquire the lock syncs the temporary file,
   replaces the journal and sends itself `SIGSTOP`. The harness observes
   the kernel stop event and checks that a separate shared lock request
   fails. Both reply pipes must be empty.
2. The harness checks the new inode, private permissions and canonical
   confirmation against the signed payment and block at 105. It kills
   the stopped process with `SIGKILL`, waits for exit and checks for EOF
   without a receipt.
3. The waiting worker acquires the lock, validates the confirmation
   against its own two earlier reads, syncs the directory and checks
   the file again. The harness compares its receipt and the final file
   with the digest, device, inode and change time observed at the stop.
   Only the surviving worker may acknowledge the payment.

The commands below use fresh report paths and the same prerequisites
as the ordinary trial. Do not run the fault injection worker by itself.
The harness is responsible for reaping the stopped process.

```bash
(
  set -eu
  umask 077
  mkdir takeover-trials
  for fork in A C; do
    python3 -B lab/concurrent_trial.py "$QBIT_P2P" \
      "takeover-trials/fork-${fork,,}-proc.json" --fork "$fork" --takeover
    python3 -B lab/concurrent_trial.py "$QBIT_P2P" \
      "takeover-trials/fork-${fork,,}-vm.json" --fork "$fork" --takeover --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyTakeoverTrials } from "./lab/verify-return-takeover.mjs";
    verifyTakeoverTrials(name => JSON.parse(readFileSync("takeover-trials/" + name + ".json")));
  '
)
```

For loopback only, omit the VM command and pass `"-proc"` as the second
argument to `verifyTakeoverTrials`. Run `node lab/verify-return-takeover.mjs`
to check the archived trials.
The verifier checks the writer's exit, the survivor's acknowledgement,
the observations and the recorded file comparison. It cannot reobserve
live locks. Both recovery processes share a host directory even when
the blockchain nodes run in separate guests. A process crash leaves
the kernel and filesystem running. The trial does not cover loss of power.

## Restart after both recovery processes exit

The `--cold-restart` scenario extends the [writer interruption](#interrupt-the-confirmation-writer)
through the next lock acquisition. It has three stages.

1. Both contenders open the unresolved intent. Each checks the payment
   independently with B and the locked wallet. The first to acquire
   the lock syncs a temporary file and replaces the intent.
2. The harness stops and kills the writer. The waiting process acquires
   the lock and verifies the replacement against its own observations.
   It too stops and is killed. At each stop the harness checks the
   exclusive lock, the visible confirmation and the empty reply pipe.
   Neither process has synced the directory.
3. Once the harness has reaped both workers it starts a new interpreter
   with `--confirm-only`. The only payment input at startup is the file.
   The reader rejects a pending record before making any lookup.
   It requests new observations from B and the wallet through fresh pipes.
   Under the lock it checks the record again, syncs the directory and
   rechecks the file identity. The harness requires one `reused` receipt
   and compares the digest, device, inode and change time with the file
   observed at the first stop.

Use the same guarded binary, isolated guest tools and Linux prerequisites
as the [ordinary trial](#recover-one-payment-concurrently). Run the
driver from the project root. It manages the stopped workers.

```bash
(
  set -eu
  umask 077
  mkdir cold-trials
  for fork in A C; do
    python3 -B lab/concurrent_trial.py "$QBIT_P2P" \
      "cold-trials/fork-${fork,,}-proc.json" --fork "$fork" --cold-restart
    python3 -B lab/concurrent_trial.py "$QBIT_P2P" \
      "cold-trials/fork-${fork,,}-vm.json" --fork "$fork" --cold-restart --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyColdTrials } from "./lab/verify-return-cold.mjs";
    verifyColdTrials(name => JSON.parse(readFileSync("cold-trials/" + name + ".json")));
  '
)
```

For a process-only run, skip the VM command and pass `"-proc"` as the
second argument to `verifyColdTrials`. Replay the archived trials
with `node lab/verify-return-cold.mjs`. The two extra observations must
occur after both exits. The trial checks recovery on a stable branch.
It leaves the host, network, nodes and miner index running. It does
not simulate a machine restart, lost storage or a second reorganization.

## Check for a second reorganization

Use the same Linux prerequisites and guarded regtest binary as the
[cold restart trial](#restart-after-both-recovery-processes-exit).
The host first observes both recovery processes exit before directory
sync. It delays the new reader until all three nodes have adopted a
different branch.

1. The competing wallet node disconnects from B. After checking regtest,
   zero peers and disabled networking, that node alone invalidates the
   tip at 105. It extends 104 with two coinbase-only blocks and restores
   the old block's eligibility with `reconsiderblock` before reconnecting.
2. B and the connected wallet learn the higher-work branch through P2P.
   Each peer checks that the former tip has negative confirmations, the
   two active blocks descend from 104 and the same signed return is back
   in its pool. The harness compares the three UTXO set hashes.
3. A new [reader](../lab/payment_displaced.py) opens the existing record.
   It requests separate observations from B and the wallet that stayed
   connected. Under the directory lock it checks the file again. Exit
   code 77 reports `displaced` with zero confirmations. A missing reply,
   inconsistent proof or file change fails the trial. No code path in
   this reader submits a transaction, rewrites the record or reports
   successful settlement.

Run from the project root with Bash and fresh output paths.

```bash
(
  set -eu
  umask 077
  mkdir displaced-trials
  for fork in A C; do
    python3 -B lab/displaced_trial.py "$QBIT_P2P" \
      "displaced-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/displaced_trial.py "$QBIT_P2P" \
      "displaced-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyDisplacedTrials } from "./lab/verify-return-displaced.mjs";
    verifyDisplacedTrials(name => JSON.parse(readFileSync("displaced-trials/" + name + ".json")));
  '
)
```

For loopback only, omit the VM command and pass `"-proc"` as the second
argument to `verifyDisplacedTrials`. To check the stored evidence
without starting nodes, run `node lab/verify-return-displaced.mjs`.
The last journal state describes the file on disk. The network now
reports a pending payment. A later confirmation needs a separate check.

## Reconfirm the pending return

Use the same Linux prerequisites, guarded regtest binary and isolated
guest tools as the [second reorganization](#check-for-a-second-reorganization).
The [driver](../lab/reconcile_trial.py) generates a new private chain,
wallets and payment for each run. The height 106 reader must refuse
the obsolete confirmation before this part of the trial can start.

1. A new [worker](../lab/payment_reconcile.py) opens the private record
   for height 105. It asks B and the wallet that remained connected for
   fresh observations of the signed return in their pools at 106.
2. When the worker requests its next miner observation, the driver
   holds the reply. B checks that its pool contains exactly the known
   return and mines one block. The wallet nodes learn it over private
   P2P. Each node verifies the block's parent, the signed transaction,
   the inactive block and its own UTXO set. Both wallets stay locked.
3. The worker receives fresh observations of 107 from B and the wallet.
   The transaction ID, signed bytes digest, replacement branch and
   peer identities must match their earlier observations. The new
   block must extend the observed tip at 106. Both replies must agree
   on the new tip and UTXO set.
4. The worker takes an exclusive directory lock. It checks the original
   record again, writes and syncs a private file, atomically replaces
   the journal and syncs the directory. It verifies the file identity
   and bytes before replying. The driver compares the receipt digest
   with the actual journal and requires a different inode.

From the project root, use Bash with fresh output paths.

```bash
(
  set -eu
  umask 077
  mkdir reconcile-trials
  for fork in A C; do
    python3 -B lab/reconcile_trial.py "$QBIT_P2P" \
      "reconcile-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/reconcile_trial.py "$QBIT_P2P" \
      "reconcile-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyReconcileTrials } from "./lab/verify-return-reconcile.mjs";
    verifyReconcileTrials(name => JSON.parse(readFileSync("reconcile-trials/" + name + ".json")));
  '
)
```

For loopback only, omit the VM command and pass `"-proc"` as the second
argument to `verifyReconcileTrials`. To check the recorded events
without starting nodes, run `node lab/verify-return-reconcile.mjs`.

If directory sync fails after the rename, the new file may already be
visible. The worker withholds acknowledgement. A missing receipt never
authorizes another payment. Recovering that particular file after a
lost reply requires a further check.

## Recover a lost receipt after directory sync

Run this private exercise with the same [guarded binary and isolation](#reconfirm-the-pending-return).
The [driver](../lab/reconcile_ack_trial.py) repeats both reorganizations
and waits for the original return to confirm again at height 107.

1. The writer syncs the replacement file, renames it, syncs the directory
   and checks the file again. While holding the exclusive lock it stops
   itself with `SIGSTOP` before writing any receipt.
2. The driver observes the kernel stop, probes the directory lock, checks
   the published file and confirms the reply pipe is empty. It sends
   `SIGKILL`, waits for exit and checks that the pipe closed without a reply.
3. A new [reader](../lab/payment_reconcile_ack.py) receives only the path
   and wallet role. It asks B and the still-connected wallet for new
   observations through fresh pipes. Both must identify the signed return,
   its active block at 107, the same parent, branch and UTXO set. B must
   have no wallet. The other peer must report a locked wallet with the
   expected spendable balance and zero pending funds.
4. The reader takes an exclusive directory lock and checks the record
   and file identity again. It returns a single `reused` receipt. The
   driver checks that the file generation and digest are unchanged.

Use Bash from the project root with new output paths.

```bash
(
  set -eu
  umask 077
  mkdir receipt-trials
  for fork in A C; do
    python3 -B lab/reconcile_ack_trial.py "$QBIT_P2P" \
      "receipt-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/reconcile_ack_trial.py "$QBIT_P2P" \
      "receipt-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyReconcileAckTrials } from "./lab/verify-return-reconcile-ack.mjs";
    verifyReconcileAckTrials(name => JSON.parse(readFileSync("receipt-trials/" + name + ".json")));
  '
)
```

For a loopback-only run, omit the VM command and pass `"-proc"` as the
second argument to `verifyReconcileAckTrials`. Replay the stored reports
with `node lab/verify-return-reconcile-ack.mjs`.

This experiment deliberately holds the tip at 107 and leaves the harness
and nodes online. The reader checks the current confirmation under those
conditions. A missing receipt never grants permission to submit a payment.
The host uses a temporary memory filesystem, so this exercise cannot
establish survival across power loss.

## Recover a receipt after the next block

The [advanced trial](../lab/advanced_trial.py) repeats the lost-reply
experiment through the writer's death. Only then does B mine a block
containing just its coinbase transaction. All three peers must see
height 108 before the driver starts a new recovery process.

Each peer reads its active block at height 107 and checks its parent,
the transaction ID and a SHA-256 digest of the signed transaction.
The block must be the direct parent of 108. The payment must have two
confirmations. Each peer checks the spent input and both unspent
outputs, runs `verifychain` at level 4 and reads its UTXO set hash.
The two wallets check the same transaction against their own records.
The tip must stay fixed during these checks.

The [reader](../lab/payment_advanced.py) asks B and the wallet that
stayed connected for fresh observations. It takes the exclusive
directory lock only after both replies agree. It checks the parent
directory and journal identity again before returning `reused`.
The stored height stays at 107. The response reports the current tip
height and confirmation count separately.

Use Node 24 and Bash from the project root. Set `QBIT_P2P` to the
guarded private daemon and `VM_TOOLS` to the isolated VM tool directory.
Use a fresh output directory for each run.

```bash
(
  set -eu
  umask 077
  mkdir advanced-trials
  for fork in A C; do
    python3 -B lab/advanced_trial.py "$QBIT_P2P" \
      "advanced-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/advanced_trial.py "$QBIT_P2P" \
      "advanced-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyAdvancedTrials } from "./lab/verify-return-advanced.mjs";
    verifyAdvancedTrials(name => JSON.parse(readFileSync("advanced-trials/" + name + ".json")));
  '
)
```

For a process-only run, omit the VM command and pass `"-proc"` as the
second argument to `verifyAdvancedTrials`. To replay the four
archived trials and two controls, run
`node lab/verify-return-advanced.mjs`.

These fixed heights, balances and roles belong to the private test
fixture. The experiment keeps the peers and harness online. A different
parent, an inactive payment or inconsistent evidence must stop the
reader before it acknowledges anything. A competing branch arriving
during this recovery window still needs a live test.

## Check a receipt on competing branches

Use the same guarded daemon and isolated lab as in the previous trial.
The [driver](../lab/stale_trial.py) and the
[control](../lab/advanced_trial.py) run the same payment and stop the
writer after it syncs the directory at 107. Both then reach height 108.

- In the control, B mines a child of the saved block. The reader finds
  the original transaction with two confirmations and returns `reused`.
- In the competing run, the isolated wallet temporarily invalidates
  its block at 107 on regtest. It builds two coinbase-only blocks from
  106, reconsiders the old block and reconnects. B and the other wallet
  adopt the branch with more cumulative work over private P2P.
- The reader starts only after all three nodes see the new branch.
  It receives just the journal path and the connected wallet's role.
  It independently requests observations from B and that wallet. Each
  peer checks the original input and both outputs. The replies must
  agree on the signed transaction digest, the replacement block at 107
  and the UTXO set hash. The directory lock
  protects the final check of the file and the reply.

The reader reports `displaced` and exits with status 77 when both
peers see the original signed transaction back in their pools and its
former block off the active chain. The saved file still describes the
last confirmation. The reader does not treat that historical state as
a current receipt. Missing, inconsistent or malformed replies stop
recovery without authorizing another payment.

Run the following from the project root with Bash and Node 24. Use a
fresh directory. Set `QBIT_P2P` and `VM_TOOLS` as above.

```bash
(
  set -eu
  umask 077
  mkdir stale-trials
  for fork in A C; do
    python3 -B lab/stale_trial.py "$QBIT_P2P" \
      "stale-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/stale_trial.py "$QBIT_P2P" \
      "stale-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    python3 -B lab/advanced_trial.py "$QBIT_P2P" \
      "stale-trials/control-${fork,,}-proc.json" --fork "$fork"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyArchive } from "./lab/verify-return-stale.mjs";
    verifyArchive(name => JSON.parse(readFileSync("stale-trials/" + name + ".json")));
  '
)
```

To check just the competing process pair, omit the VM and control
commands, import `verifyStaleTrials` and call it with the same reader
and a second argument of `"-proc"`. Run `node lab/verify-return-stale.mjs`
to check all six stored reports
offline. The private trial ends with the return still pending. A later
confirmation needs a fresh check of its actual inclusion block.

## Confirm the return after a third reorganization

This exercise starts with the [competing branch](#check-a-receipt-on-competing-branches).
At 108 the disconnected wallet has rejoined, the former 107 is inactive
and each pool contains the same signed return. The reader has refused
the old receipt. A new worker opens that journal and queries B and the
connected wallet. Only the harness can ask B to mine.

The worker requires both peers to observe the same transition from
pending at 108 to confirmed at 109. It checks the new block's parent,
the inactive inclusion, the transaction ID and signed bytes, the fee,
the UTXO set hash and the locked wallet's balances. It then locks the
directory, rechecks the file, syncs a temporary file, renames it and
syncs the directory before returning a receipt. Recovery never sends
the transaction again. If directory sync fails, the new file may be
visible even though no receipt was issued.

With the same guarded build, VM tools, Bash and Node 24, start from the
repository root and use a new output directory.

```bash
(
  set -eu
  umask 077
  mkdir settlement
  for fork in A C; do
    python3 -B lab/settle_trial.py "$QBIT_P2P" \
      "settlement/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/settle_trial.py "$QBIT_P2P" \
      "settlement/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    python3 -B lab/stale_trial.py "$QBIT_P2P" \
      "settlement/control-${fork,,}-proc.json" --fork "$fork"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyArchive } from "./lab/verify-return-settle.mjs";
    verifyArchive(name => JSON.parse(readFileSync("settlement/" + name + ".json")));
  '
)
```

For loopback only, run the two process forks and call
`verifySettleTrials(read, "-proc")` with the same file reader.
Run `node lab/verify-return-settle.mjs` to check the [stored
trials](../evidence/v0.12-dev.27/README.md) offline. Both controls must
stop with one pending transaction and an unchanged journal. The extended
trials must finish with one active payment, zero pending transactions
and a receipt that names the new inclusion.

## Recover after rename at 109

The [trial](../lab/resume_trial.py) repeats the preceding payment and
three reorganizations. The writer syncs a temporary file and renames
it over the record for 107. It then stops before syncing the directory.
The harness observes the kernel stop, checks that the writer still
holds the exclusive lock, reads the new file and confirms that the
reply pipe is empty. It kills that writer before starting recovery.

The replacement process receives the path and the role of the connected
wallet. It opens the visible record and independently requests the
current state from B and the locked wallet. It requires the exact
payment in active block 109, unchanged fees and matching UTXO sets.
After taking the directory lock it checks the file identity and contents
on both sides of directory sync. A failed sync or a changed file prevents
a receipt. This fixed-height check cannot authorize another payment.

Use Bash and Node 24 from the project root. Set `QBIT_P2P` and
`VM_TOOLS` to the guarded binary and isolated VM tools described above.
Use a new output directory and disposable wallets.

```bash
(
  set -eu
  umask 077
  mkdir resume-trials
  for fork in A C; do
    python3 -B lab/resume_trial.py "$QBIT_P2P" \
      "resume-trials/fork-${fork,,}-proc.json" --fork "$fork"
    python3 -B lab/resume_trial.py "$QBIT_P2P" \
      "resume-trials/fork-${fork,,}-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    python3 -B lab/settle_trial.py "$QBIT_P2P" \
      "resume-trials/control-${fork,,}-proc.json" --fork "$fork"
  done
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { verifyArchive } from "./lab/verify-return-settle-resume.mjs";
    verifyArchive(name => JSON.parse(readFileSync("resume-trials/" + name + ".json")));
  '
)
```

For loopback only, run the two process forks and use
`verifyResumeTrials(read, "-proc")` with the same reader. For an offline
check of the six archived reports,
run `node lab/verify-return-settle-resume.mjs`. The uninterrupted controls
must issue the receipt directly. Interrupted writers must exit without a
receipt and only the fresh process may acknowledge the unchanged file.
These checks leave the host and all three nodes running during recovery.
They do not establish durability across a host power cut.

## Replace block 109 during recovery

The [fourth fork](../lab/revoked_trial.py) starts from the same stopped
writer as the preceding exercise. The harness kills the writer before
directory sync. While the reader is offline, one wallet disconnects and
builds two blocks on 108 that exclude the return. Only that isolated
regtest wallet uses local chain controls. B and the connected wallet
follow the higher-work branch through the private peer links.

Run the following with Bash, Node 24 and the same guarded binary and VM
tools as above. Each invocation creates its own wallet and transaction.
Use an empty output path. For process runs only, leave `VM_TOOLS` unset.

```bash
(
  set -eu
  umask 077
  mkdir revoked-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/revoked_trial.py "$QBIT_P2P" \
      "revoked-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/resume_trial.py "$QBIT_P2P" \
      "revoked-trials/control-$side-proc.json" --fork "$fork"
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/revoked_trial.py "$QBIT_P2P" \
        "revoked-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyRevokedTrials } from "./lab/verify-return-revoked.mjs";
    const read = name => JSON.parse(readFileSync("revoked-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyRevokedTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

At 110 every peer must see one pending return, the original transaction
ID and signed bytes, and zero confirmations. The reader asks B and the
locked wallet again. It must report displacement with exit code 77 and
leave the visible record unchanged. This is an expected worker exit.
The trial itself exits successfully only after checking the result.
Each control keeps 109 active and must acknowledge the existing file
after directory sync. Both paths check a single debit and fee.

For offline replay use `node lab/verify-return-revoked.mjs`. The
archived reports distinguish the
native node observations from the host reader's decision.

## Recover a lost transaction pool at 110

The [pool recovery exercise](../lab/pool_trial.py) extends the preceding
fourth fork. The reader has already rejected the stale receipt. Both
wallets go offline before the harness kills only the disposable miner
process. B restarts from the same directory on the same private port.
The harness checks the UTXO set, the unspent input, both missing outputs
and an empty transaction pool before allowing C to connect.

Use the guarded `QBIT_P2P` binary with Node 24, Python 3 and Bash from
the repository root. Set `VM_TOOLS` to the prepared isolated guest tools
directory for both topologies, or leave it unset for loopback only.
Use a new output directory each time.

```bash
(
  set -eu
  umask 077
  mkdir pool-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/pool_trial.py "$QBIT_P2P" \
      "pool-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/revoked_trial.py "$QBIT_P2P" \
      "pool-trials/control-$side-proc.json" --fork "$fork"
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/pool_trial.py "$QBIT_P2P" \
        "pool-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyPoolTrials } from "./lab/verify-return-pool.mjs";
    const read = name => JSON.parse(readFileSync("pool-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyPoolTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

The controls end at 110 with the return pending. In each extended run,
B must still have an empty pool when C connects. C previews the payment
before requesting one relay. If the transfer already happened, the
exercise fails its precondition. B checks the received bytes before A
can reconnect. All peers check the same signed transaction, the two
outputs and the active tip at 111. The journal still points to the
inactive 109 throughout recovery. Issuing an updated receipt is separate.

Run `node lab/verify-return-pool.mjs` to check the saved reports
offline without starting nodes or virtual machines.

## Renew a displaced receipt at 111

The [renewal trial](../lab/renew_trial.py) runs the miner recovery above
with an additional host worker. The worker can request payment lookups
only. While the return is pending, it checks that B and the online locked
wallet agree about the displaced block. At 111 it requires the same
payment on the direct child of their observed tip. A change in either
guest's boot identity invalidates the first observation.

Use the guarded `QBIT_P2P` binary with Node 24, Python 3 and Bash from
the repository root. Set `VM_TOOLS` to the prepared isolated guest tools
directory for both topologies, or leave it unset for loopback only.
Use a new output directory each time.

```bash
(
  set -eu
  umask 077
  mkdir renew-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/renew_trial.py "$QBIT_P2P" \
      "renew-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/pool_trial.py "$QBIT_P2P" \
      "renew-trials/control-$side-proc.json" --fork "$fork"
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/renew_trial.py "$QBIT_P2P" \
        "renew-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyRenewTrials } from "./lab/verify-return-renew.mjs";
    const read = name => JSON.parse(readFileSync("renew-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyRenewTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

The two controls stop after the original payment is mined at 111.
Their journals still refer to the inactive block at 109. For renewal,
the host takes a nonblocking exclusive directory lock and checks the file
generation again. It syncs a private temporary file, atomically replaces
the old record and syncs the parent directory before issuing a receipt.
The next worker starts from the file and the wallet role alone. It checks
both peers again and syncs the directory without replacing the file.

The directory must be private to the owner. All writers must honor the
same lock. The test uses disposable storage and cannot establish survival
of a physical power failure. Run `node lab/verify-return-renew.mjs` for
offline replay.

## Recover a lost renewal reply at 111

The [reply loss trial](../lab/renew_reply_trial.py) reuses the miner
recovery and adds an interruption immediately before the receipt is
written to the reply pipe. The writer has already synced the replacement
and its directory and checked the visible file. The host observes a
kernel stop and checks the exclusive lock, journal and empty pipe. It
terminates only that disposable worker with SIGKILL and checks for EOF.

Use the guarded `QBIT_P2P` binary with Node 24, Python 3 and Bash from
the repository root. Set `VM_TOOLS` to the prepared isolated guest tools
directory for both topologies, or leave it unset for loopback only.
Use a new output directory each time.

```bash
(
  set -eu
  umask 077
  mkdir reply-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/renew_reply_trial.py "$QBIT_P2P" \
      "reply-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/renew_trial.py "$QBIT_P2P" \
      "reply-trials/control-$side-proc.json" --fork "$fork"
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/renew_reply_trial.py "$QBIT_P2P" \
        "reply-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyReplyTrials } from "./lab/verify-return-renew-reply.mjs";
    const read = name => JSON.parse(readFileSync("reply-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyReplyTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

The controls let the writer reply normally. In a fault trial, a fresh
interpreter receives the wallet role and journal path in recovery mode.
It rejects the displaced file at 109, asks B and the locked wallet about
the active payment and syncs the same file's directory before returning
one receipt. The host then asks A, B and C again, including the sending
wallet even when it was not the recovery reader's peer.

Run `node lab/verify-return-renew-reply.mjs` to check the
saved reports without starting
any nodes. The trial tests a process failure while the host filesystem
remains available. It does not simulate a power cut.

## Check a synced receipt after a fork

The [private trial](../lab/renew_check_trial.py) starts from the same
interruption at height 111. A disconnected wallet replaces that block
with two empty blocks. Only this isolated regtest wallet changes its
local block selection. B and the other wallet learn the new branch over
native P2P. On the control path the original block stays active.

The new reader receives only the role of the wallet and the journal path.
It queries B and the wallet before locking and rechecking the same file.
Exit 77 means the saved block is inactive and the original signed payment
is pending. Exit 0 requires the original active inclusion. An invalid record,
a file race or inconsistent observations cannot authorize either result.
The harness checks the result and repeats the audit on all three nodes.

Use Node 24, Python 3.11 or later and Bash. Set `QBIT_P2P` and optionally
`VM_TOOLS` as in the preceding section. Use a fresh report directory.

```bash
(
  set -eu
  umask 077
  mkdir check-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/renew_check_trial.py "$QBIT_P2P" \
      "check-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/renew_check_trial.py "$QBIT_P2P" \
      "check-trials/control-$side-proc.json" --fork "$fork" --control
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/renew_check_trial.py "$QBIT_P2P" \
        "check-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyCheckTrials } from "./lab/verify-return-renew-check.mjs";
    const read = name => JSON.parse(readFileSync("check-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyCheckTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

Run `node lab/verify-return-renew-check.mjs` to replay the
saved reports offline. These fixtures
use fixed heights, test amounts and fees. They stop before another miner
confirms the pending payment.

## Reconfirm the pending return at 113

The [driver](../lab/reconfirm_trial.py) continues after the refusal at
height 112. Both wallets stay locked. The worker receives only the wallet
role and receipt path. The harness asks the wallet-free miner B to mine
one block from its existing pool between the worker's two pairs of reads.
It never sends payment bytes to B during this step.

The worker accepts a new receipt only when both peers agree on the
original payment and the block directly extending the observed tip.
It checks the file generation under lock, replaces the record, syncs the
directory and verifies the new file before replying. A second process
must confirm that exact block before reusing the receipt. In the control,
B waits. The worker exits 77 and leaves the historical receipt untouched.
The driver verifies these outcomes and exits zero on either expected path.

Use Node 24, Python 3.11 or later, Bash and the pinned private daemon
in `QBIT_P2P`. Set `VM_TOOLS` for the isolated guest runs. Use a fresh
output directory. The guest runs need the same private VM tools as above.

```bash
(
  set -eu
  umask 077
  mkdir reconfirm-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/reconfirm_trial.py "$QBIT_P2P" \
      "reconfirm-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/reconfirm_trial.py "$QBIT_P2P" \
      "reconfirm-trials/control-$side-proc.json" --fork "$fork" --control
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/reconfirm_trial.py "$QBIT_P2P" \
        "reconfirm-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyReconfirmTrials } from "./lab/verify-return-reconfirm.mjs";
    const read = name => JSON.parse(readFileSync("reconfirm-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyReconfirmTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

Run `node lab/verify-return-reconfirm.mjs` for an offline check of the
saved trials. These fixtures require
the worker to observe the payment pending before the new block arrives.
They use fixed regtest heights and amounts.

## Start recovery after block 113

The [late recovery trial](../lab/late_trial.py) starts a new worker after
the previous reader withheld the stale receipt at height 112. B mines
the original signed return from its own transaction pool while no receipt
worker is running. A, B and C independently verify the new ledger first.
Only the wallet role and the path to the receipt from 111 go to the new
process. The worker must establish the active block without receiving the
previous reader's view of the pending transaction.

Two rounds of fresh lookups must agree on the peers, payment identity,
inactive block at 111, active block at 113, parent and UTXO digest. A changed
view stops recovery. If both rounds report pending, the worker exits 77
and the trial checks that the old file is intact. On confirmation the
worker replaces the file once and syncs the directory before replying.
Another process must check the saved block with both peers and reuse the
same file. The final three-node audit also checks the debit and fee.

Use the private environment above with Node 24, Python 3.11 or later,
Bash and the pinned `QBIT_P2P` binary. Set `VM_TOOLS` for the isolated
three-guest runs. Choose a fresh output directory for each invocation.

```bash
(
  set -eu
  umask 077
  mkdir late-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/late_trial.py "$QBIT_P2P" \
      "late-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/late_trial.py "$QBIT_P2P" \
      "late-trials/control-$side-proc.json" --fork "$fork" --control
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/late_trial.py "$QBIT_P2P" \
        "late-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyLateTrials } from "./lab/verify-return-late-recovery.mjs";
    const read = name => JSON.parse(readFileSync("late-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyLateTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

Run `node lab/verify-return-late-recovery.mjs` to check the
archived trials offline. This
exercise requires height 113 to be the active tip. A later tip needs a
separate check of the inclusion block and its confirmation depth.

## Recover after three confirmations

The [depth trial](../lab/depth_trial.py) starts with the same refusal at
112. B mines the return at 113, then adds two blocks containing only their
coinbase transactions. Each node reads the actual block at 113, checks
its parent, follows each child to the observed tip and verifies the
signed transaction, both outputs and the UTXO set through local RPC.
The locked wallets must agree with the ledger. C also checks its single
outgoing entry, original amount and fee.

The [worker](../lab/payment_depth.py) receives the receipt path and the
role of the connected wallet. At 115 it must obtain two consistent pairs
of observations from B and that wallet. The inactive block must match
the receipt on disk. Under lock the worker rechecks the file generation,
replaces it with a receipt for 113, syncs the directory and checks the
record again. B then mines 116. A new process checks the same inclusion
at four confirmations and reuses the file. The pending control leaves
the receipt at 111 untouched and returns no confirmation.

Use the guarded private binary and the isolated VM tools described above.
Run this Bash snippet from a fresh working directory at the project root.
Leave `VM_TOOLS` unset for process-only checks.

```bash
(
  set -eu
  umask 077
  mkdir depth-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/depth_trial.py "$QBIT_P2P" \
      "depth-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/depth_trial.py "$QBIT_P2P" \
      "depth-trials/control-$side-proc.json" --fork "$fork" --control
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/depth_trial.py "$QBIT_P2P" \
        "depth-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyDepthTrials } from "./lab/verify-return-depth.mjs";
    const read = name => JSON.parse(readFileSync("depth-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyDepthTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

Run `node lab/verify-return-depth.mjs` to check the
saved runs offline. This fixture
uses fixed regtest heights and amounts. The tip advances between processes
and remains stable while each process reads its peers.

## Advance the tip between two reads

This regtest trial checks a receipt after the transaction moves from a
displaced block at 111 to the active block at 113. The [recovery worker](../lab/payment_moving.py)
reads B and the locked wallet at 114. B mines one empty block. All
three nodes reach 115 before the worker collects its second pair of views.

The worker verifies the same payment, inclusion block, peer boots and
direct extension of the first tip. It checks the receipt generation
again under a directory lock. It returns `advanced` (exit 78) without
confirming the payment or writing the file. Conflicting histories,
inconsistent views and a competing file replacement fail validation.
The pending control at 112 returns `displaced` (exit 77).

A fresh worker at 115 gets two identical pairs and replaces the old
receipt once. A retry at 116 checks both peers and reuses the same
file. The receipt always identifies the inclusion block. A tip change
within one pair of reads is outside the live trial.

Use the guarded private binary and the isolated VM tools described above.
Run this Bash snippet from a fresh working directory at the project root.
Leave `VM_TOOLS` unset for process-only checks.

```bash
(
  set -eu
  umask 077
  mkdir moving-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/moving_trial.py "$QBIT_P2P" \
      "moving-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/moving_trial.py "$QBIT_P2P" \
      "moving-trials/control-$side-proc.json" --fork "$fork" --control
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/moving_trial.py "$QBIT_P2P" \
        "moving-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { verifyArchive, verifyControls, verifyMovingTrials } from "./lab/verify-return-moving.mjs";
    const read = name => JSON.parse(readFileSync("moving-trials/" + name + ".json"));
    if (process.argv[1]) {
      verifyArchive(read);
    } else {
      const ids = [...verifyMovingTrials(read, "-proc"), ...verifyControls(read)];
      assert.equal(new Set(ids).size, ids.length);
    }
  ' "${VM_TOOLS:-}"
)
```

Run `node lab/verify-return-moving.mjs` to check the
saved runs offline. This fixture
uses fixed regtest heights and amounts. All VM links use mutual TLS.

## Check the first pair of replies

The [first-pair trial](../lab/first_trial.py) advances the miner from
height 114 to 115 as soon as the reader requests its **first** locked
wallet observation. The miner has already answered at 114. The reader
must exit with code 79 after exactly two replies. It must preserve the
receipt without acknowledging confirmation or asking for a second pair.

A new reader checks two matching pairs at 115. It records inclusion at
113 exactly once. At 116 a separate reader reuses the receipt. The
ledger must show one 2.5 test QBIT debit and one 2,910-satoshi fee.
The pending controls end at 112 with exit code 77 and no receipt change.

Use the pinned private P2P build on an isolated host. Choose a fresh
output directory. The harness explicitly reannounces the original signed
return after the miner loses its volatile pool.

```bash
(
  set -eu
  umask 077
  mkdir first-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/first_trial.py "$QBIT_P2P" "first-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/first_trial.py "$QBIT_P2P" "first-trials/control-$side-proc.json" --fork "$fork" --control
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/first_trial.py "$QBIT_P2P" "first-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
)
```

With the historical replay archive available, run
`node lab/verify-return-first.mjs --reports first-trials`. Add
`--process-only` if the VM runs were omitted. The verifier checks both
competing miners and distinguishes this schedule from the second-pair
exercise below.

## Mine between the miner and wallet replies

The [split trial](../lab/split_trial.py) starts the reader at height
114 and obtains one matching pair of views. On the next pair it delivers
B's reply and waits for the worker to request the locked wallet. Only
then does B mine one empty block. All three nodes reach 115 before the
wallet replies. The harness checks the original receipt throughout.

The [worker](../lab/payment_split.py) validates each response, including
the payment, branch, inclusion, wallet state and guest identity. It
checks that the wallet observed the direct child of the miner's tip.
It then locks the directory and verifies that the file generation still
matches the original.

| Observation | Exit | Receipt action |
| --- | ---: | --- |
| Same payment pending at 112 | 77 | Keep the file and withhold confirmation |
| One empty child between two complete pairs | 78 | Keep the file and retry in a new process |
| One empty child between B and the wallet in a pair | 79 | Keep the file and retry in a new process |
| Inconsistent history, identity or file generation | 1 | Stop without publishing |
| Two matching pairs at 115 | 0 | Replace once with the inclusion at 113 and sync the directory |
| Same active inclusion on disk at 116 | 0 | Verify one pair and reuse the file |

These exit codes describe this fixed regtest fixture. Use the private
P2P binary and VM tools above. Run from the project root in Bash with
a fresh report directory. Leave `VM_TOOLS` unset for loopback only.

```bash
(
  set -eu
  umask 077
  mkdir split-trials
  for fork in A C; do
    side=${fork,,}
    python3 -B lab/split_trial.py "$QBIT_P2P" "split-trials/fork-$side-proc.json" --fork "$fork"
    python3 -B lab/split_trial.py "$QBIT_P2P" "split-trials/control-$side-proc.json" --fork "$fork" --control
    if [[ -n ${VM_TOOLS:-} ]]; then
      python3 -B lab/split_trial.py "$QBIT_P2P" "split-trials/fork-$side-vm.json" --fork "$fork" --vm-tools "$VM_TOOLS"
    fi
  done
  if [[ -n ${VM_TOOLS:-} ]]; then
    node lab/verify-return-split.mjs --reports split-trials
  else
    node lab/verify-return-split.mjs --reports split-trials --process-only
  fi
)
```

Run `node lab/verify-return-split.mjs` without arguments to check the
archived results.
The harness controls mining, disconnection and replay of the same
signed payment. All coins and keys are temporary.
