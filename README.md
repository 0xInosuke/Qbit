# Qbit

Qbit is an experimental project exploring post-quantum payments on a
private Bitcoin-style regression chain. It tests ML-DSA-65 signatures
with Bitcoin Core 32.1 block validation, transaction relay and wallet recovery.

**Use disposable keys and valueless test coins only.** Keep RPC on loopback.
Never point a test at a production wallet, a Bitcoin data directory or a public peer.

[Contribute](CONTRIBUTING.md) · [Good first issues](https://github.com/blockchainjd/Qbit/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) · [Development log](PROGRESS.md) · [Security](SECURITY.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Find a starting point

| Area | How it works | Where to start |
| --- | --- | --- |
| Protocol | A witness-v2 spending path uses ML-DSA-65. The project compares other behavior with Bitcoin rules. | [Core](core/README.md) and [behavior comparison](core/BITCOIN-PARITY.md) |
| Networking | The offline relay and the isolated native P2P build have separate network guards. | [Relay stability](core/STABILITY.md) and [private P2P](core/P2P-BUILD.md) |
| Applications | The native explorer and wallet use local RPC adapters. A separate JavaScript demo uses a bundled ledger. | [Native explorer](native/README.md), [wallet](wallet/README.md) and [source guide](#source-guide) |

**Current priorities** include handling a second tip change during a relay
retry, testing wallet recovery and making short network experiments easier
to reproduce. See [open tasks](https://github.com/blockchainjd/Qbit/issues?q=is%3Aopen+is%3Aissue+label%3A%22help+wanted%22)
and the [progress thread](https://github.com/blockchainjd/Qbit/issues/1).
No public launch or coin allocation has been decided.

## Public source · v0.12-dev.39

This snapshot includes the private testnet source, build scripts, lab tools
and test code. Use temporary keys and valueless test coins. The network
experiments ran on isolated processes and virtual machines on one host.

For the self-contained tests, use Linux, Node.js 24.8 or later in the 24.x
series, Python 3.11+, OpenSSL and a POSIX shell. From the repository root, run

```sh
node --test --test-isolation=none --test-reporter=spec $(cat PUBLIC-TESTS.txt)
```

The public list passed all 522 tests for dev.39. The full local suite
passed 2,096 tests including replays of private run records. Those
records stay private. The three newer JSON files in `evidence/` contain
only build fingerprints for the offline wallet, relay and lab checks.
The unfiltered test command and replay tools
require the matching local archive. See the [development log](PROGRESS.md)
and [public updates](https://github.com/blockchainjd/Qbit/issues/1).

## Refresh a delayed block response · v0.12-dev.39

The [opt-in relay client](core/STABILITY.md#refresh-before-the-first-body-byte)
can cancel a stale request after the response headers arrive. In a
three-VM comparison the receiver accepted all 16 blocks and avoided
eight duplicate downloads. Once the first byte arrives, the receiver
finishes the page and counts any duplicates. The default relay keeps
its original behavior.

The [first-pair wallet trial](core/P2P-BUILD.md#check-the-first-pair-of-replies)
changes the chain tip between the first miner and wallet replies.
The reader preserves the original receipt and waits for a consistent
view before confirming the payment.

## Check both peers before replacing a receipt · v0.12-dev.38

In the [private wallet trial](core/P2P-BUILD.md#mine-between-the-miner-and-wallet-replies),
the miner answers at height 114. A new block arrives before the locked
wallet answers at 115. The worker keeps the original file and withholds
confirmation. A fresh reader checks both peers twice and records the
payment's actual inclusion at 113.

The [relay trial](core/STABILITY.md#retrieve-the-remaining-blocks-from-a-slow-peer)
checks a slower source that has eight blocks the faster source lacks.
The follower retrieved all 16 blocks in one round. Refreshing the
unanswered request eliminated eight duplicate downloads in this
three-guest comparison.

## Refresh unanswered requests and defer a wallet update · v0.12-dev.37

When one peer advances the chain, the [private relay](core/STABILITY.md#refresh-an-unanswered-request)
can still catch up with a slower peer. If its response headers have yet
to arrive, the relay requests blocks again from the new tip. In the
three-guest comparison, this cut
duplicate downloads from eight blocks to zero. Responses already in
progress can still overlap.

The [wallet recovery trial](core/P2P-BUILD.md#advance-the-tip-between-two-reads)
now moves the tip between two checks. The worker leaves the receipt
untouched until the miner and the locked wallet give the same answer
twice. On retry it records the payment block at 113, even though the
chain has reached 115. These are isolated regtest exercises.

## Keep the payment block as confirmations grow · v0.12-dev.36

After a reorganization the [wallet recovery trial](core/P2P-BUILD.md#recover-after-three-confirmations)
now follows the same payment across later blocks. The worker replaces the
old receipt at three confirmations and reuses it at four. Both receipts
identify block 113, where the miner included the transaction.

The [private recovery relay](core/STABILITY.md#an-import-that-outlasts-the-grace-period)
began waiting for local imports before asking the next source for blocks.
With a delayed import, this eliminated eight repeated downloads in the
native comparison. Slow network replies
can still lead to overlapping requests.

## Recover a receipt after the miner has already confirmed payment · v0.12-dev.35

The [private wallet recovery worker](lab/payment_late.py) can start
after B has mined the return again. It reads the miner and a locked wallet
twice. Both must agree that the old block is inactive and the same signed
payment is in the new block. A retry checks both peers before reusing the
file. If the return is still pending, the caller gets no receipt.

[Run the two recovery scenarios](core/P2P-BUILD.md#start-recovery-after-block-113)
or review the evidence. The
[poll report](lab/SOAK-WINDOW.md#check-follower-polls) also identifies
intervals when C reports no successful contact with either source.

## Reconfirm a return payment after a fork · v0.12-dev.34

If a fork removes the return payment from block 111, the wallet keeps
the old receipt on disk but withholds it from the caller. The new
[worker](lab/payment_reconfirm.py) checks the pending transaction with
the miner and a locked wallet. When B mines that same transaction at 113,
both peers must confirm it before the worker replaces the receipt. A new
process can verify and reuse the file. With no new block, the old file
stays untouched and the caller receives no receipt.

[Run the private trial](core/P2P-BUILD.md#reconfirm-the-pending-return-at-113)
or inspect the observations.
The [stability observer](lab/SOAK-WINDOW.md#reconcile-download-counters)
also distinguishes a delayed download counter from a change in chain height.

## Withhold an interrupted receipt after a chain reorganization · v0.12-dev.33

After the writer dies at height 111, the [recovery reader](lab/payment_renew_check.py)
checks the saved payment with the miner and a locked wallet. If the payment
has returned to the transaction pool, the reader leaves the file untouched
and withholds the receipt. On the original branch it can still return the
saved receipt. The private trials check
both outcomes, including a separate audit of the sending wallet.

[Reproduce the checks](core/P2P-BUILD.md#check-a-synced-receipt-after-a-fork)
or [compare network and CPU use during recovery](lab/SOAK-WINDOW.md#compare-recovery-and-baseline-intervals).

## Recover a receipt when the writer dies before its reply · v0.12-dev.32

The [private exercise](lab/renew_reply_trial.py) stops the writer after
it has synced the new record at block 111, while the reply pipe is still
empty. A [fresh reader](lab/payment_renew_reply.py) accepts only that
confirmation. It asks the miner and a locked wallet again before returning
the receipt. All three nodes then check the payment, balances and fee.

[Reproduce the recovery](core/P2P-BUILD.md#recover-a-lost-renewal-reply-at-111)
or inspect the reports. The separate
[stability observer](lab/SOAK-ATTEMPTS.md#compare-two-snapshots-before-the-first-day)
can now verify that a later report extends the same running exercise.

## Renew a receipt when a payment returns to the chain · v0.12-dev.31

The [private wallet exercise](lab/renew_trial.py) now replaces a receipt
for an inactive block. While the payment is pending at 110, the wallet
withholds confirmation. After B mines it at 111, the [receipt worker](lab/payment_renew.py)
checks the miner and a locked wallet again. It publishes the new record
only if both agree and the original file is unchanged. A second process
confirms the same payment and reuses the file without another send.

[Run the exercise](core/P2P-BUILD.md#renew-a-displaced-receipt-at-111)
or check the evidence. The fixed
block heights and payment amounts belong to the private test fixture.

## Recover a payment after the miner loses its transaction pool · v0.12-dev.30

After a fork removes a payment from the chain, a miner can lose the
pending transaction if its process stops abruptly. In this private
exercise, B restarts at block 110 with the same ledger and an empty
pool. C uses its locked wallet to relay the original signed payment.
B accepts it over the only connected peer link. A reconnects and all
three nodes check the payment before and after B mines block 111.

The [recovery trial](lab/pool_trial.py) checks for one wallet debit and
one fee. It leaves the displaced receipt at 109 unacknowledged. The
relay is explicit and uses disposable regtest coins.

[Run the exercise](core/P2P-BUILD.md#recover-a-lost-transaction-pool-at-110)
or inspect the reports.

## Withhold a receipt after a chain change · v0.12-dev.29

If the wallet stops during a payment update, its last saved block can
leave the active chain before recovery. In this private test, block 109
is replaced and the original signed return moves back to the transaction
pool. The [reader](lab/payment_resume.py) checks with the miner and a
locked wallet. It reports the payment as pending and leaves the file
untouched. If the block remains active, the same reader completes the
directory sync and issues the receipt. Neither path sends another payment.

[Run both cases](core/P2P-BUILD.md#replace-block-109-during-recovery)
or inspect the evidence. This is a
fixed-height private exercise with valueless test coins.

## Recover a receipt after an interrupted file update · v0.12-dev.28

The new payment record can be visible before its directory entry has
been synced. In the private lab, the writer dies during that interval.
A [fresh process](lab/payment_resume.py) checks the payment at height
109 with the miner and a locked wallet. It syncs the directory and
acknowledges the same file only if both peers agree and the file stays
unchanged. It never signs or submits a transaction.

[Run the interruption and control cases](core/P2P-BUILD.md#recover-after-rename-at-109)
or inspect the records. This exercise
simulates a process failure with the host and its filesystem still online.

## Recover a payment that returns to the chain · v0.12-dev.27

When a fork removes a payment, the old receipt loses its confirmation.
In this private test, the wallet waits while the original transaction
is pending. B mines it from its pool at height 109. The [recovery
worker](lab/payment_settle.py) checks the active block, transaction,
fee and balances with B and a locked wallet before updating the saved
receipt. It cannot sign or submit a payment.

[Run the trial](core/P2P-BUILD.md#confirm-the-return-after-a-third-reorganization)
or inspect the reports. This is a
fixed regtest scenario with valueless test coins. For native builds
the [pinned upstream archive](core/P2P-BUILD.md#build-offline) ships
separately from the Qbit source and Git backup.

## Check a payment receipt after a chain reorganization · v0.12-dev.26

A payment in block 107 can have two confirmations or none when the
chain reaches height 108. The difference is whether the active chain
still contains that block. The [private recovery reader](lab/payment_advanced.py)
checks the saved block hash and the signed payment with the miner and
a locked wallet. If the original block has left the chain and the
payment is back in the pool, it reports the payment as pending and
withholds the receipt. Neither outcome sends funds or edits the file.

[Run the two cases](core/P2P-BUILD.md#check-a-receipt-on-competing-branches)
or compare their results.

## Recover a payment receipt after the next block · v0.12-dev.25

B confirms a return payment in block 107. The writer saves the record
but dies before sending a receipt. B then mines block 108.
The [recovery reader](lab/payment_advanced.py) checks B and a locked
wallet independently. Both must still see the signed transaction in
block 107 with two confirmations. Recovery leaves the original journal
untouched and has no command to send funds.

[Run the private trial](core/P2P-BUILD.md#recover-a-receipt-after-the-next-block)
or review the evidence. This trial
covers one new block on the same branch. The separate three-VM stability
run passed its first day and still has a 72-hour target.

## A full day of stability data and a recovered wallet receipt · v0.12-dev.24

The three-VM stability run reached its first 24-hour checkpoint after
144 recovery cycles. The follower reported zero duplicate downloads.
[Replay the first 1,441 samples](lab/SOAK-ATTEMPTS.md#verify-the-first-day)
to check the clocks, network counters, CPU, memory and disk measurements.
The 72-hour target still needs the final audits and shutdown checks.

A separate [private payment trial](core/P2P-BUILD.md#recover-a-lost-receipt-after-directory-sync)
kills the writer after it saves a new confirmation at height 107 and
before it replies. A fresh process checks both the miner and a locked
wallet, then acknowledges the same record. The wallet sends the return
payment only once.

Run both checks offline from this directory with Python 3.11+ and Node 24.

```sh
python3 -B lab/soak-day.py verify evidence/v0.12-dev.24
node lab/verify-return-reconcile-ack.mjs
```

See the trial evidence and limits.

## Reconfirm a payment after two reorganizations · v0.12-dev.23

The [private reconciliation trial](core/P2P-BUILD.md#reconfirm-the-pending-return)
continues from the pending return at height 106. Miner B includes the
same signed transaction at 107. A fresh recovery process checks B and
a locked wallet before and after mining. It replaces the obsolete
confirmation only when both agree, then syncs the directory and checks
the new file before acknowledging the payment. The wallet submits the
return once across both reorganizations.

Replay the recorded trials with
`node lab/verify-return-reconcile.mjs` on Node 24. This is a controlled
regtest exercise with a host-side payment journal.

## Detect a displaced confirmation after restart · v0.12-dev.22

What if the chain changes while the payment recovery processes are down?
In this [private trial](core/P2P-BUILD.md#check-for-a-second-reorganization),
the return payment loses its confirmation at 105 and reappears in the
transaction pool. At height 106 a fresh process checks the miner and a
locked wallet. It reports `displaced` and leaves the old journal untouched.
It cannot acknowledge the payment or send it again.

Run `node lab/verify-return-displaced.mjs` with Node 24 to replay the
recorded trials. The payment is still
pending when these trials end.

## Cold restart after two interrupted recoveries · v0.12-dev.21

In the [private restart trial](core/P2P-BUILD.md#restart-after-both-recovery-processes-exit),
the writer and the next process both die before syncing the payment
directory. A fresh process opens the existing confirmation and checks
it against new replies from the miner and locked wallet. Only after
syncing the directory and rechecking the file can it report success.
This reader cannot publish a confirmation or submit a payment.

Run `node lab/verify-return-cold.mjs` with Node 24 to replay the
recorded trials. The chain stays at
height 105 during recovery. The host and nodes remain online.

## Recovery after a writer exits before directory sync · v0.12-dev.20

The [private takeover trial](core/P2P-BUILD.md#interrupt-the-confirmation-writer)
stops the process that replaces the payment journal and kills it while it
still holds the lock. A waiting process checks the visible confirmation
against its own miner and wallet replies. It syncs the directory and
acknowledges the same file without another payment or file replacement.
Recovery also rejects a byte-identical file swap during the sync.

Use Node 24 and `node lab/verify-return-takeover.mjs` to replay the
trial records. These tests cover a
process crash on one host. Durability after power loss remains untested.

## Two processes recovering one payment · v0.12-dev.19

In the [private concurrency trial](core/P2P-BUILD.md#recover-one-payment-concurrently),
two processes open the same unresolved payment and independently query
the miner and locked wallet. Both wait for the journal lock. One writes
the confirmation. The other verifies that record against its own replies
and reuses it without another write. Neither process can submit a payment.

Use Node 24 and `node lab/verify-return-concurrent.mjs` to replay the
four recorded trials offline. The
processes share a private local directory on a single host.

## Recovering a lost confirmation reply · v0.12-dev.18

The [private payment trial](core/P2P-BUILD.md#recover-a-lost-confirmation-reply)
stops the supervisor after it saves a confirmation and before it replies.
Its replacement reopens the record and checks the miner and locked wallet
again. If the recorded block and fresh observations agree, the caller
receives confirmation without another payment or journal write.

Run `node lab/verify-return-ack.mjs` with Node 24 to replay the
archived trials offline. The harness,
miner index and three private nodes remain online during both interruptions.

## Restarting the payment supervisor · v0.12-dev.17

The [private trial](core/P2P-BUILD.md#restart-the-payment-supervisor)
stops the process responsible for deciding whether a payment has
confirmed. Its replacement starts with just the journal path and
wallet role. It reads the payment identity from disk and asks the
miner and locked wallet for fresh observations. It cannot submit a
transaction. The test harness and nodes stay online.

Run `node lab/verify-return-supervisor.mjs` with Node 24 to replay
the four recorded trials offline.

## Recovering an interrupted payment check · v0.12-dev.16

The [private test](core/P2P-BUILD.md#restart-an-interrupted-payment-check)
stops the observer after the miner answers and before the observer
receives the wallet reply. The payment stays unresolved. A replacement
process opens the journal, queries both nodes again and records a
confirmation only after their views agree. The miner refreshes its
index without downloading the same block twice.

Run `node lab/verify-return-interrupted.mjs` with Node 24 to
replay the records offline. The
supervisor and nodes stay online throughout the interruption.

## When the retry also sees a new block · v0.12-dev.15

The [private observer](core/P2P-BUILD.md#stop-after-a-second-tip-change)
now stops after one unsuccessful retry. A block can arrive between
the miner and wallet replies even on the retry. In that case the
observer leaves the payment unresolved. A new process must check
both nodes again before recording a confirmation.

Use `node lab/verify-return-bounded.mjs` with Node 24 for
offline replay. The lab uses the
existing private node build. Native wallet behavior and consensus
rules are unchanged.

## When the chain changes between reads · v0.12-dev.14

The miner can report a confirmed payment just before a competing branch
removes its block. In the [private read trial](core/P2P-BUILD.md#change-the-tip-between-reads),
the observer now leaves the original intent untouched when the locked
wallet sees the replacement branch. A fresh process queries both nodes
again. It records the return as pending only after their reports agree.
Once the miner includes the original payment again, a third process
checks the new confirmation. The observers have no send command.

Run `node lab/verify-return-mixed.mjs` with Node 24 to replay the
recorded observations offline. This
experiment covers one controlled reorganization in the private lab.
It leaves the native wallet, network guards and consensus rules unchanged.

## A confirmed payment returns to the pool · v0.12-dev.13

When a higher-work branch replaces a block, the payment can lose its
confirmation and stay in the transaction pool. The [private fork trial](core/P2P-BUILD.md#revoke-a-displaced-confirmation)
checks the miner's index against a locked wallet. It removes the old
height and block hash together, then stops the observer before it can
acknowledge the change. A new observer can recognize the same signed
payment in a later block without sending it again.

Run `node lab/verify-return-rollback.mjs` with Node 24 to check the
archived trials. The observer runs on
the lab host. Wallet defaults, consensus and network access are unchanged.

## A payment mined while the controller is down · v0.12-dev.12

An empty transaction pool can mean that the miner confirmed a payment
or that the payment never arrived. The [private lab](core/P2P-BUILD.md#mine-during-controller-downtime)
now tests both cases after two controller interruptions. The new process
checks the miner's active block and the sender's locked wallet before
recording the original payment's block hash and height. An undelivered
payment stays unresolved. Neither path resubmits it.

Run `node lab/verify-return-settled.mjs` with Node 24 to replay the
saved observations. This experiment
changes the lab controller only. It does not change wallet defaults,
native consensus rules or network access.

## A second restart after the miner reads its pool · v0.12-dev.11

The [private payment lab](core/P2P-BUILD.md#lose-the-miner-reply)
can now interrupt recovery just before the controller sees the miner's
reply. The next process queries the miner again. If the transaction is
there, it checks the original signed bytes and the sender's traffic
before recording receipt. If the pool is empty, it leaves the payment
unresolved. Neither path sends the transaction again.

Run `node lab/verify-return-recheck.mjs` with Node 24 to check the
saved trials. This change affects
the host controller in the private lab. Native wallet defaults and
consensus rules are unchanged.

## Recovering after the payment controller exits · v0.12-dev.10

What should a wallet do if its controller stops just after sending a
transaction? The [private lab](core/P2P-BUILD.md#restart-the-payment-controller)
starts a fresh process with a small record of the pending payment. It asks
the miner for the original transaction and checks both ends of the link.
Restarting never triggers a second submission. If the payment disappears
with the connection, the record stays unresolved.

Run `node lab/verify-return-controller.mjs` with Node 24 to replay the
saved trials. The controller runs on
the lab host. Native wallet defaults and consensus rules are unchanged.

## Checking the link before a retry · v0.12-dev.9

A miner's empty pool can become stale before a wallet retries. The
[private relay lab](core/P2P-BUILD.md#payment-after-the-last-empty-check)
checks the original payment and the replacement connection again just
before the fallback call. If the sender has already sent the transaction,
it cancels the retry. Delivery remains unknown until the miner identifies
the same signed transaction.

Run `node lab/verify-return-race.mjs` on Node 24 to replay the
saved trials. The lab also records
[startup failures](core/P2P-BUILD.md#private-startup-check) without
printing credentials or command arguments. These changes affect the
private test harness. Native wallet defaults and consensus are unchanged.

## Late payment on a replacement connection · v0.12-dev.8

The [private relay lab](core/P2P-BUILD.md#late-payment-on-a-replacement-connection)
now cancels an authorized second submission when the miner finds the
original payment at its final check. The miner checks the transaction ID,
the digest of the signed bytes and the traffic on the same connection.
An empty pool alone never authorizes a retry.

Use Node 24 and `node lab/verify-return-arrival.mjs` to check the
saved trials. The lab delayed the
first submission on purpose. The payment crossed the new link over
native P2P. The wallet defaults and consensus rules are unchanged.

## Disconnect before delivery · v0.12-dev.7

The [private peer lab](core/P2P-BUILD.md#disconnect-before-delivery) can now
drop a paused connection before the miner receives a pending payment.
After reconnecting, the miner checks its empty pool again. By default
the lab stops at height 104 with delivery unknown and the payer isolated.
An explicit `--reannounce-on-empty` permits one more announcement of the
original signed transaction. Only a matching miner receipt allows the
peer group to reunite and mine at 105. The wallet stays locked.

Use Node 24 and `node lab/verify-return-drop.mjs` to replay the
saved trials. These options belong
to the private lab. Wallet policy and the native binaries are unchanged.

## Recover a receipt after a disconnect · v0.12-dev.6

The [private peer lab](core/P2P-BUILD.md#recover-a-receipt-after-a-disconnect)
withholds the wallet's local send reply. It then disconnects both peers
after the miner has a pending transaction but before the controller has
verified which one. After reconnecting, the miner checks the original
signed bytes in its own pool. Neither peer needs another copy.

Run `node lab/verify-return-reconnect.mjs` with Node 24 to replay the
saved trials. The lab keeps the payer
isolated until the miner supplies a matching receipt.

## Verify delivery after a missing send reply · v0.12-dev.5

The [private recovery lab](core/P2P-BUILD.md#verify-delivery-after-a-missing-send-reply)
pauses the wallet's outbound peer traffic and withholds a successful RPC
reply from the sender. While the miner's pool is empty, delivery stays
unknown. The lab resumes the original connection without submitting the
payment again. Only the miner's independent receipt proves delivery.

Use Node 24 and `node lab/verify-return-reply.mjs` to replay the
saved evidence offline. This is a
controlled fault in the test adapter. Wallet defaults remain unchanged.

## Skip a retry when the miner already has the payment · v0.12-dev.4

In the [private recovery lab](core/P2P-BUILD.md#check-a-return-that-arrives-just-before-the-retry-decision),
the miner checks the same peer and transaction pool again just before a
retry. If the original signed return has arrived, the wallet sends nothing
more. The lab counts send requests and checks the bytes each peer saw.
The controlled trials deliberately deliver the payment between checks.
The wallet's normal rebroadcast schedule stays unchanged.

Run `node lab/verify-return-late.mjs` with Node 24 to check the
saved trials offline.

## Deliver a recovered payment to an empty miner · v0.12-dev.3

The [private relay lab](core/P2P-BUILD.md#recover-a-return-when-the-miner-loses-its-pool)
isolates the payer and restarts the miner without its transaction pool.
It gives the restored wallet a 15-second observation window before requesting
one explicit retry if needed. The miner checks the original signed bytes on
its only link. The normal wallet keeps Bitcoin Core's broadcast schedule.
Run `node lab/verify-return-relay.mjs` with Node 24 to replay the
saved observations offline.

## Recover the same return twice before reconnecting · v0.12-dev.2

The [private recovery lab](core/P2P-BUILD.md#interrupt-the-recovered-wallet-before-reconnection)
interrupts C's daemon again after its locked wallet recovers a pending payment.
It checks for one 2.5 test QBIT debit and one fee whether B waits for C or
mines during the second outage. Storage stays intact. Use Node 24 to run
`node lab/verify-return-twice.mjs` and replay the
six saved trials without starting nodes.

## Verify ML-DSA-65 across Node, Java and Qbit Core · v0.12-dev.1

A disposable JDK 25 key receives 7 test QBIT and signs a payment to a native
wallet through three isolated loopback nodes. The [interoperability guide](core/ML-DSA-INTEROP.md)
covers the independent provider, public verification cases and C++ checks.
Use `node lab/verify-mldsa.mjs` with Node 24 to replay the [saved payment and
separate VM recovery trial](evidence/v0.12-dev.1/README.md) offline.

## Recover a pending return after a node crash · v0.11-dev.25

Can a wallet recover a signed return after the node crashes without saving its transaction pool? The [private restart exercise](core/P2P-BUILD.md#restart-the-returning-wallet-after-rollback) isolates the sender while it loads its encrypted wallet. The miner either waits for the sender or confirms the transaction during the outage.

Use `node lab/verify-return-resume.mjs` on Node 24 to replay the recorded observations without starting daemons.

## Follow a return payment through a reorganization · v0.11-dev.24

A recovered wallet sends 2.5 test QBIT back to its original payer. What happens when the block confirming the return loses its place in the chain? The [private fork exercise](core/P2P-BUILD.md#replace-the-block-confirming-a-return-payment) isolates each wallet in turn. It checks both wallet balances against an independent explorer and tracks the same signed return from confirmation to pending and back.

Run `node lab/verify-return.mjs` on Node 24 to check the saved records offline.

## Spend a payment after wallet recovery · v0.11-dev.23

Can a wallet restored from a backup made before payment use the coins it recovers? The [three-node exercise](core/P2P-BUILD.md#spend-a-recovered-receipt) follows 7 test QBIT from A to C and 2.5 back to A. A wallet-free miner checks both transfers. The original request stays paid while C's available balance changes.

Run `node lab/verify-spend.mjs` on Node 24 to replay the saved observations offline. The browser stays read-only.

## Verify two equal payment requests · v0.11-dev.22

Use the [receiving exercise](core/P2P-BUILD.md#check-the-receiving-page-through-a-branch-switch) to follow one payment through backup recovery, a competing branch and a new confirmation. The recipient opens two saved requests for the same amount. Only one should show a payment, even when both pages display the same wallet balance.

Inspect the results or replay the saved trials with `node lab/verify-receiver-view.mjs` on Node 24.

## Check the wallet after a branch switch · v0.11-dev.21

The [wallet](wallet/README.md) hides receipt details and confirmation badges when a read fails or the snapshot expires. It keeps the last known balances and their timestamp visible. When live reads resume, the page warns if an earlier confirmed receipt has moved back to pending.

[Check the wallet API against the local explorer](core/P2P-BUILD.md#compare-wallet-and-explorer-after-restart) or replay the saved observations with `node lab/verify-payer-view.mjs`. The exercise uses disposable private regtest wallets.

## Recover pending change after a full payer restart · v0.11-dev.20

[Restart the payer before the miner confirms again](core/P2P-BUILD.md#reboot-while-a-payment-is-pending-on-the-replacement-branch). A opens its original wallet offline, follows a replacement branch and checks that the same signed payment enters and leaves the local transaction pool once. The wallet and explorer must agree when change moves from spendable to pending and back.

Compare the three restart timings or run `node lab/verify-payer-cold.mjs` to check the saved observations without starting a node.

## Restart the payer from its original disk · v0.11-dev.19

[Run the private recovery exercise](core/P2P-BUILD.md#restart-the-payer-from-its-original-disk). A fresh payer process opens the existing locked wallet and reads its old confirmation while disconnected. After reconnecting, it follows a higher-work branch and checks the same payment against two live peers and the local explorer.

Six trials compare a full payer restart, a daemon restart and an exit without recovery on loopback and on isolated Linux guests sharing one host. Replay the records with `node lab/verify-payer-reboot.mjs`.

## Check a missing recovery reply · v0.11-dev.18

[Compare two successful restarts with a controlled exit](core/P2P-BUILD.md#check-a-missing-recovery-reply). The controller verifies that the payer acknowledged the command before the connection closed. In that case the two remaining peers settle the payment without claiming a successful payer restart.

The private trials cover both restart timings, the controlled exit and three additional controls on local processes and isolated Linux guests sharing one host. Use `node lab/verify-payer-exit.mjs` to replay the saved evidence.

## Trace two restarts during a reorganization · v0.11-dev.17

[Run the competing branch exercise](core/P2P-BUILD.md#compare-payer-restart-timings) to compare a payer that rejoins before the replacement block with one that returns after it. Both paths check wallet recovery, the pool, the ledger and the local explorer index. A failed recovery command distinguishes a controller deadline from a guest-reported failure.

The saved trials include both timings on three local processes and three isolated Linux guests on a single host. Each payment settled once at height 104. Replay them with `node lab/verify-reorg-recovery.mjs`.

## Recover a payer after an interrupted payment · v0.11-dev.16

[Run the private restart exercise](core/P2P-BUILD.md#recover-a-payer-before-its-first-confirmation) to follow an interrupted payment from the first startup checks through wallet and ledger verification. The payer reconnects, downloads the missing block and checks inclusion before loading its wallet. It sends no further transaction data in the observed recovery window.

Replay the recorded runs with Node 24. Two independent trials on each topology recovered at height 102. A separate competing branch exercise settled at 104. The previous intermittent failure remains unexplained.

## Match a locked wallet payment to the explorer · v0.11-dev.15

Use [the receipt check](core/PAYMENT-STATUS.md#match-a-reviewed-payment-to-the-explorer) with the saved transaction ID, recipient and amount. It checks the selected output against the locked payer wallet and a local explorer index. The command returns a link fragment you can open in the native explorer on the same node.

In the disconnected exercise, five wallet observations matched the running HTTP explorer across a rollback and two confirmations on the replacement branch. A separate private network exercise covers payer restarts.

## Follow a payment output · v0.11-dev.14

Open a transfer in the [native explorer](native/README.md#follow-a-payment-output) and select **Output 0** or another numbered output. Bookmark the link to follow that amount through confirmation, rollback and reconfirmation. The page shows the address balance separately and warns when the local node has no peers.

The private network trials compare the explorer with the locked wallet across four restart timings. In the delayed case, the payer catches up by reading one new block from its local node. The recipient sees one credit.

## Catch up after a payment confirms offline · v0.11-dev.13

[Compare four payer restart timings](core/P2P-BUILD.md#compare-payer-restart-timings) in the private lab. In the new exercise the locked wallet restores its pending payment while disconnected. The miner confirms it before the payer rejoins. The payer then learns the block from its peer and records a single debit.

Use [one stability snapshot](lab/SOAK-ATTEMPTS.md#capture-one-consistent-observation) to check supervisor identity, elapsed time and resource usage against the same samples.

## Identify a payment that spent change · v0.11-dev.12

[Check a later payment by its transaction ID](core/PAYMENT-STATUS.md#verify-a-payment-that-spent-change) using `--spent-by` on a locked, disconnected review wallet. The command verifies the signed input against the earlier payment's change. A separate private network exercise stops the payer twice and observes the wallet restoring one pending transaction while disconnected.

## Track unspent change · v0.11-dev.11

[Check a payment's change](core/PAYMENT-STATUS.md#check-the-change-output) on a locked, disconnected wallet with `--change`. The terminal shows how much remains when pending spends are included. Private P2P tests also restart a payer before a replacement confirmation and check that loading the wallet leaves the recovered transaction in the pool exactly once.

## Check an earlier confirmation · v0.11-dev.10

[Use a saved block hash](core/PAYMENT-STATUS.md#check-an-earlier-confirmation) to find out whether a payment still has its original confirmation, has moved to another block or has lost confirmation. The locked wallet reader checks the signed bytes in the earlier block. Separate native P2P exercises follow a payer that stops on one branch and restarts after its payment is mined again on another.

## Check competing payments · v0.11-dev.9

[Compare two reviewed payments](core/PAYMENT-STATUS.md#compare-two-competing-payments) with `--compare` to identify the active transaction and its debit after a reorganization. The terminal checks both records while the payer stays locked. Recovery exercises cover a disconnected fork and a separate native P2P payment mined while the payer daemon was down.

## Reconcile a payment after a restart · v0.11-dev.8

[Check the original transaction ID with `--reconcile`](core/PAYMENT-STATUS.md#reconcile-after-a-restart) to see which inputs remain unspent and whether the payment plus fee is pending or confirmed. The command keeps the wallet locked. In two crash exercises, the same signed payment could return on wallet load or stay inactive until it re-entered the pool. An inactive record is no reason to pay again.

## Check an interrupted payment · v0.11-dev.7

[Look up a reviewed payment](core/PAYMENT-STATUS.md) by its transaction ID with the payer wallet locked. The terminal checks the wallet, local mempool and active chain on a disconnected `qbitd-review` node. A missing receipt cannot establish that a payment failed. Never resend on the strength of a status lookup. Acceptance records cover lost responses, rollback, reconfirmation and competing spends.

## Review a payment while locked · v0.11-dev.6

[Review and confirm a payment](core/PAYMENT-REVIEW.md) in the disconnected terminal lab. The dedicated `qbitd-review` daemon checks the exact inputs, recipient, fee, change and active chain tip before signing. The original lab and private P2P binaries remain separate. Acceptance records cover a same-height replacement block, a competing spend, a new change address and a two-input payment.

## Native wallet and backup recovery · v0.11-dev.5

Use the [wallet viewer](wallet/README.md) to inspect a locked Qbit Core wallet, follow individual incoming payments and see a warning when a confirmed receipt returns to pending. From the Linux x86-64 package with Node 24.8 or later, run the following command.

```sh
node wallet/demo.mjs --binary bin/qbitd-lab
```

Open the private link printed in the terminal on the same machine. Keep the link private. The disposable receiver starts with 7 spendable test QBIT and 2.5 pending. One demo block after 30 seconds confirms the second payment. Ctrl+C ends the session. The browser offers no signing or sending controls.

[Save a receiving request](wallet/README.md#save-a-receiving-request) and [capture a complete backup](wallet/README.md#back-up-and-recover-requests). Save its fingerprint separately. Before relying on a backup, [compare the restored copy with the locked wallet](wallet/README.md#compare-with-the-current-wallet). The terminal can now detect a change address used after backup and a new key batch even when the remaining address count repeats. This comparison is optional and requires the original disconnected lab node.

Acceptance records cover both stale backups, a fresh restore with the same next address, and two independent three-node trials through a chain reorganization. The [stability reader](lab/SOAK-ATTEMPTS.md) tracks each continuous run separately.

## Native block explorer · v0.10-dev.1

Watch an ML-DSA-65 test payment confirm on a disconnected Qbit Core node. From the extracted Linux x86-64 package, run the following with Node.js 24.8 or later.

```sh
node native/demo.mjs --binary bin/qbitd-lab
```

Open [the local explorer](http://127.0.0.1:4848/) on that machine or use the payment link printed in the terminal. The demo starts at height 101, mines every 15 seconds and removes its temporary wallet and chain when you press Ctrl+C. Use only disposable test data. The timer belongs to this demo.

The [standalone explorer](native/README.md) also reads an existing private node. Search by height, block hash, transaction ID or address. The acceptance report tracks one payment through a chain reorganization, including the interval when the recipient's confirmed balance returned to zero. The browser has no signing or mining controls.

### Reconnection timing · v0.9-dev.5

The reconnection comparison measures how quickly an isolated miner recovers two linked transactions after its process exits unexpectedly. In all four 15-second Qbit observations the pool remained empty. The private lab controller then requested one parent-first announcement of the original signed pair. Each payment was credited once.

Run `node lab/compare-reconnect.mjs` to inspect the saved results, including the [Taproot control](core/TAPROOT-RECONNECT.md). The [observer](core/WATCH-PAIR.md) is read-only. The automatic retry is limited to the disposable experiment. No node or wallet defaults have changed.

### Miner recovery · v0.9-dev.4

Use [pair status](core/PAIR-STATUS.md) to check a pending payment and its parent transaction without unlocking a wallet. If neither appears in the local pool, check a known block with `--block`. A payment may already have been mined. Do not create another payment based on an empty pool.

The miner recovery exercise tests what happens when a wallet-free miner loses both transactions before saving them. It checks the signed transaction bytes received from a single connected peer and the recipient's balance after mining.

### Dependent payments · v0.9-dev.3

Dependent payments can survive an isolated miner restart and chain reorganization in the tested private network. A dependent payment spends an earlier transaction's output before it has been confirmed. Use the command that matches the node and the signed records you already have.

- A connected node that still holds the pair can [request relay in dependency order](core/RELAY-PAIR.md).
- A disconnected lab that retained both wallet records and only the parent in its pool can [recover the original child](core/RECOVER-PAIR.md).

Both commands preview by default and need only local RPC access. Never send a new payment to repair an uncertain receipt. Only disposable test data is supported.

### Single-payment recovery · v0.9-dev.2

If a wallet payment was created while disconnected, [preview the existing transaction](core/REANNOUNCE.md) before asking the sender to relay it again. The command requires a live private relay peer and the original signed wallet transaction in the local pool. Check the receiving node separately. Sending a new payment can pay twice.

The recovery experiments cover temporary disconnection, reconfirmation, conflicting wallet receipts and a comparison with Core's Taproot wallet. Run `node lab/verify-partition.mjs` for an offline evidence check.

### Native peer network

The [native P2P guide](core/P2P-BUILD.md) covers a separate loopback-only regtest executable and mutually authenticated transport between isolated guests. Recorded checks cover transaction propagation before mining, confirmation by another node, fork recovery and rejection of unpinned identities. The public network and launch configuration remain out of scope.

## v0.8 private network recovery

The [v0.8 recovery relay](core/STABILITY.md) refreshes block requests after each accepted page, follows restarted nodes and records resource usage. See the measurements, [read a resource window](lab/SOAK-WINDOW.md) or [check supervisor identity and sampling continuity](lab/SOAK-CONTINUITY.md). Long-run acceptance remains open.

## Native private block relay

The [native Qbit lab](core/README.md) builds an isolated node from Bitcoin Core 32.1 and adds a private ML-DSA-65 spending path. Its [compatibility target](core/BITCOIN-PARITY.md) is to preserve Bitcoin behavior outside the signature change. The [native wallet guide](core/WALLET.md) covers encrypted key generation, address creation, payments, change, backups and recovery. See the wallet test results. Existing Bitcoin signature types remain available.

The [private relay guide](core/NETWORK.md) covers setup, certificate pinning and catch-up between native nodes. The recovery results cover a confirmed payment across three isolated Linux VMs, a two-process fork and recovery after process termination. The original relay keeps Core P2P off. Public network interoperability, full wallet compatibility, physical-host isolation and independent review remain open.

**Distribution is undecided.** All lab coins are disposable. No allocation, snapshot, claim process or merged mining is configured. Never use real keys, a Bitcoin data directory or BTC with this software.

## Earlier JavaScript testnet · v0.7

The remainder of this page describes the standalone **v0.7 simulation**. Its explorer, ledger, timings, addresses and balances are separate from the native node. The demonstration's ten-second timer does not represent the native node's 600-second target.

Qbit v0.7 is a standalone blockchain prototype built from scratch. Sign a payment with ML-DSA-65, mine a block using proof of work and have a second node verify the ledger from genesis. Qbit borrows Bitcoin's unspent transaction output (UTXO) model and subsidy halvings. It has its own genesis block, addresses and transaction format. Its test unit is **Q**. It cannot transfer funds to or from Bitcoin mainnet.

**Use only test coins with no monetary value.** Keep these services on a trusted private network. Never send BTC, import real keys or use Qbit to hold funds. A public ledger cannot recover private keys.

## Quick start · Qbit Explorer

Use an official Node.js release with native ML-DSA-65 support, version 24.8 or later. From the directory containing this file, run the explorer without installing any third-party packages.

```sh
npm run explorer
```

Open [Qbit Explorer on port 3718](http://127.0.0.1:3718/). You can also start it with `node explorer.mjs`. A fresh demo mines five blocks at startup, then mines roughly every 10 seconds. The visible page checks for updates every 1.5 seconds. Four temporary wallets generate signed test payments automatically. Some blocks contain only a mining reward. Switch off **Auto-mine** to pause the timer or click **Mine block** to add one block manually. Press Ctrl+C in the terminal to stop the service.

- Press **/** to focus search. Try `0` for genesis or `#2` for the first block with a payment in a fresh demo. Blocks 1–4 show **Untimed** because the protocol records timestamps starting at height 5.
- Select **Latest transaction** or **Miner address** to inspect a payment or account. Search accepts a full 64-character block hash or transaction ID, or a complete `qdev1` address. Use the copy buttons to get full values. Transferred amounts exclude change. Address totals cover the whole ledger, with the latest 25 transactions and 25 rewards shown separately.
- Click **Download public ledger** in the header. Run `node verify.mjs path/to/downloaded-ledger.json` to verify the export offline. Compare the height and tip hash with the corresponding block in the explorer.

### Choose a ledger

The explorer, the [three-node browser demo](#browser-demo) and [standalone peers](#standalone-nodes-and-restart-recovery) each have separate ledgers. Running them together does not sync them. To inspect a peer's ledger or an export, use `--ledger`. The peer example below also uses port 3718, so stop the explorer first or run it on another port, for example `PORT=3722 node explorer.mjs --ledger node-a.json` in a POSIX shell.

| Command | Behavior |
| --- | --- |
| `node explorer.mjs --paused` | Start with automatic mining off. A fresh demo still creates the initial five blocks. |
| `node explorer.mjs --seed example.json` | Verify the public ledger once and mine on an independent copy. The seed file stays unchanged. |
| `node explorer.mjs --data-dir private/explorer` | Save the demo ledger as `qbit-explorer.json` in a dedicated directory after initialization and each block. Restart with the same directory to continue. An existing checkpoint takes precedence over `--seed`. |
| `node explorer.mjs --ledger example.json` | Verify the selected public ledger from genesis and display it read-only. Mining is disabled. The explorer checks for changes on refresh. If a later file fails verification, it warns and keeps showing the last verified ledger. |

Use a regular JSON ledger file of at most 16 MiB. An invalid initial ledger prevents startup. Keep `--ledger` separate from `--seed` and `--data-dir`. Give each demo its own checkpoint directory. Without a checkpoint, stopping the explorer discards its in-memory chain. Each demo start creates fresh wallet keys, even when resuming a saved chain. Old rewards remain visible but the new wallets cannot spend them. Demo mining stops at height 10,000 or when the ledger has no room for another block within 16 MiB.

## Browser demo

Use this separate three-node console to send payments yourself, simulate an outage or try a fork. It runs all three nodes in one process. Anyone who can reach the demo locally can operate all three wallets. Stopping the process discards the wallets and in-memory ledgers. Standalone CLI nodes can save, load and sync public ledgers. Offline signing runs separately.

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

The v0.6 networking features remain available. Each node can fetch and verify blocks from one to four preconfigured private peers in parallel. The network keeps the block and signature formats from v0.4 and v0.5.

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
node --test --test-isolation=none --test-reporter=spec $(cat PUBLIC-TESTS.txt)
```

The first command runs the whole demo in memory. Use `node demo.mjs my-run.json` to export the ledger to a new file as well. The second command checks the bundled public example. Expect height 2, a supply of 100 Q and tip hash `000854c583bc313395e94e76fea575956a83092fd41012dd76cb337d18545794`. Each new demo generates fresh wallets, so its hashes will differ. The full test suite uses Node 24.8+ and Python 3.11+ for the stability reporter tests. It briefly starts local HTTP listeners and child processes and shuts them down on completion.

## Protocol rules for the v0.7 demo

| Area | Private testnet rules |
| --- | --- |
| Issuance | Genesis pays no reward. There is no initial allocation. Blocks 1 through 210,000 pay 50 Q each. The subsidy halves every 210,000 blocks, rounded down to the smallest unit. The cap is 21 million Q. The schedule allows a total of 20,999,999.9769 Q. Halvings have no fixed calendar dates. |
| Amounts | 1 Q equals 100,000,000 base units. The ledger uses safe integers only. The web API transmits decimal strings. |
| Transactions | One signer can combine multiple unspent outputs they own. Total input value must equal total output value. Fees are zero. Outputs created in a block become spendable in the next block. |
| Signatures | The native Node.js crypto library implements ML-DSA-65, specified in [NIST FIPS 204](https://doi.org/10.6028/NIST.FIPS.204). The SPKI DER public key occupies 1,974 bytes and the signature 3,309 bytes. Both travel as standard Base64. A full example block with one payment and change takes about 7.8 kB. |
| Addresses | Append the lowercase hexadecimal SHA-256 digest of the DER public key to `qdev1`. For the checksum, append the first eight hex characters of the SHA-256 digest of that entire string. |
| Transaction and block identifiers | The network keeps `qchain-devnet-v1` for compatibility with ledgers and signatures from before the rename. Signing messages, transaction IDs, reward outputs, transaction lists and block headers each use distinct domain tags. Fixed-order JSON arrays define the encoding. Transaction IDs exclude signatures. The block commitment covers signatures and transaction order. |
| Mining and sync | Append an eight-byte big-endian nonce to the encoded block header and apply SHA-256 twice. Blocks 1–4 use 12 difficulty bits. From block 5 onward, the header includes a timestamp in seconds and the difficulty. The hash must begin with the required number of zero bits. Work per block is 2 raised to the difficulty in bits. Genesis contributes zero. The valid chain with greater cumulative work wins. |
| Capacity | A block holds at most 1,000,000 bytes of compact JSON and up to 256 regular transactions. Each transaction allows up to 256 inputs and 256 outputs. The three-node web demo limits the chain to 500 blocks. The separate explorer demo stops mining at height 10,000. The CLI verifier accepts files up to 16 MiB. |

## Difficulty and compatibility

- From block 5, timestamps must increase strictly and stay within 120 seconds ahead of the local clock. Retargeting starts at block 11 and repeats every six blocks. The previous six timestamps span five intervals with a combined target of 50 seconds. Below 35 seconds, difficulty rises by one bit. Above 70 seconds, it falls by one bit. It stays unchanged from 35 through 70 seconds inclusive. Difficulty ranges from 9 to 16 bits.
- Run `node simulate.mjs` to reproduce five seeded simulations of 600 blocks each. The target is 10 seconds per block. Short windows and difficulty limits can move the actual average away from the target. The test parameters offer no guarantee of stability or resistance to attacks.
- **Older ledgers.** Qbit retains the original network ID, genesis block and block format at heights 0–4. Fixed-difficulty ledgers from older versions at height 5 or above cannot be imported directly. Keep the old files and verify them with the matching version. Do not mix those versions on one test network.

## Scope of validation

ML-DSA-65 protects transaction signatures. Low difficulty, short adjustment windows and full-chain replay suit private functional testing. The tests did not cover failures across physical machines, an independent security audit, public stress testing or custody of real assets. Keep valuable keys out of the web and offline signing examples. The VMs shut down after the private tests. A public testnet and mainnet launch are outside this release's scope.

## Acceptance records

The v0.7 regression log covers all 109 tests, including 18 new explorer checks. The earlier VM reports below describe the v0.6 node software.

See the [development log](PROGRESS.md) for release history. The acceptance suite uses Linux, the OpenSSL CLI and a POSIX shell. The isolated VM tests also require the QEMU tools in the [lab guide](lab/README-base.md).

### Historical v0.6 results

After downloading the source, open the [v0.6 private testnet acceptance report](plan.html) in a browser. These results predate the standalone explorer. Testing used Node.js 24.22.3. Three independent Linux virtual machines (VMs) demonstrated payment confirmation while one node was down and catch-up after it returned. The v0.6 records cover [91 tests](evidence/v0.6/regression.txt), [three-VM recovery](evidence/v0.6/mesh.json), [two-VM relay](evidence/v0.6/relay.json), [reconnection after a partition](evidence/v0.6/basic.json) and [a fork after a difficulty adjustment](evidence/v0.6/retarget.json). The VM records use UTC. The report uses Singapore time.

From the matching v0.6 release root, run `node lab/verify-evidence.mjs` to check SHA-256 digests for 16 distinct files, key events in the four lab runs and the test counts offline. This check cannot authenticate the records or replace a rerun. Editing tested files changes their digests. Keep the original release for comparison. Earlier records remain in `evidence/v0.5/` and at the top level of `evidence/`.

## Source guide

### Native node and viewers

| Start here | Responsibility |
| --- | --- |
| [Core](core/README.md) | Build profiles, offline checks, private peer links and terminal wallet commands |
| [Explorer](native/README.md) | `native/server.mjs` validates queries. `native/index.mjs` builds a consistent chain and mempool view. |
| [Wallet](wallet/README.md) | `wallet/server.mjs` checks the session. `wallet/snapshot.mjs` and `wallet/receive.mjs` verify balances and receipts. |
| [Shared HTTP service](shared/viewer-http.mjs) | Loopback binding, origin checks, four static assets, response headers and shutdown |
| [Shared RPC transport](shared/rpc-transport.mjs) | Cookie rotation, fixed loopback routes, response limits and JSON-RPC envelopes |
| [Demo setup](shared/demo-lab.mjs) | Temporary node lifecycle, test rewards and automatic relocking after a demo wallet operation |

Keep query permissions in [native/rpc.mjs](native/rpc.mjs) and [wallet/rpc.mjs](wallet/rpc.mjs). The browser scripts under each `public/` directory only consume their own viewer's HTTP API. The two `demo.mjs` launchers control mining. Standalone viewer servers have no mining controls.

Run the viewer checks after changing shared code. The [RPC fixture](test-support/rpc-fixture.mjs) lets tests exercise both readers against a temporary loopback endpoint.

### Earlier JavaScript testnet

- `explorer.mjs` serves the standalone explorer. `explorer/source.mjs` manages the demo or read-only ledger, `explorer/index.mjs` indexes the verified chain and `explorer/public/` contains the interface.
- `mempool.mjs` manages pending transactions. `difficulty.mjs` and `simulate.mjs` handle retargeting and simulation.
- `link.mjs` handles mutual authentication on the private network. `lab/` contains the VM test tools.
- `offline.mjs` and `backup.mjs` provide offline signing and encrypted test backups.
- `wallet.mjs` generates keys, derives addresses, signs messages and verifies signatures.
- `chain.mjs` manages the UTXO set, mining, amount checks and full-chain replay.
- `peer.mjs` serves the read-only node API. `sync.mjs` handles incremental transfers and candidate chain reconstruction. `store.mjs` verifies, saves and restores ledgers.
- `server.mjs` and `web/` provide the local node console and block explorer.
- `demo.mjs`, `verify.mjs` and `example.json` provide a headless demo and a verifiable sample ledger.
- `test/` covers wallets, transactions, issuance, sync, rollback on errors and HTTP access restrictions.
