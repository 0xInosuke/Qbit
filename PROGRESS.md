# Qbit private testnet development log

The entries below describe the results and scope of each run at the time. Local development commit IDs refer to the original Git history. The first public v0.6 source snapshot was published later as [fce3866](https://github.com/blockchainjd/Qbit/commit/fce3866f177abcda154fdc810f98bf7a0bd65df7). Each lab run generates fresh test wallets, signatures and tip hashes. Historical hashes here identify the original runs. Detailed records from v0.7 onward stay with the private test runs. This public log summarizes those results.

## 2026-12-24, 10:00 Singapore time · v0.12-dev.38 defer confirmation when miner and wallet see different tips

- The [recovery worker](lab/payment_split.py) now checks for a new block between the miner's reply and the locked wallet's reply. In four recoveries, B reported 114 and the wallet reported 115 in the second pair. The worker exited 79 without confirming or changing the file. A fresh reader verified both peers twice at 115, recorded inclusion at 113 once and synced the directory. Another process reused the receipt at 116. C saw a single 2.5 test QBIT debit and one 2,910-satoshi fee. Both pending controls kept the original receipt at 112.
- The private P2P guard and three-process restart at 106 passed. The wallet recoveries covered A and C as competing miners, each on loopback and in three Linux guests with mutual TLS on one host. The controls used loopback. The harness explicitly reannounced the original signed return after B lost its volatile pool. No physical-host trial or new daemon build was performed.
- In the three-guest relay comparison, C retrieved all 16 blocks in each stage, including eight available only from delayed A. Refreshing before headers reduced repeats from eight to zero and JSON response bytes from 12,539 to 8,550. These counts exclude requests and transport overhead. In a separate reboot, C caught up 101 blocks and then recovered from three outages in 21.66 seconds with no repeats, reaching 105.
- The third long run on its earlier relay reached 20,580.42 continuous seconds at 09:40:57. The 344 samples extend dev.37 by 56 readings and six recoveries. C recorded 35 recoveries, 35 downloaded blocks and zero repeats. Resource counters cover 343 intervals. Attempt 2 previously reached 24 hours. No run has reached 72 hours.
- Node 24.22.3 passed all 2,019 tests and 74 standalone JavaScript verifiers. Next, advance the tip within the first pair of live reads. Require the original file to survive without confirmation, then verify inclusion at 113 and exactly one debit and fee on retry.

## 2026-12-24, 09:09 Singapore time · v0.12-dev.37 refresh unanswered requests and defer receipt replacement

- The [relay](core/STABILITY.md#refresh-an-unanswered-request) refreshes a peer's outstanding request once if a new active tip supersedes its locator before headers arrive. In a three-guest comparison, C accepted eight blocks per stage. Repeated blocks fell from eight to zero and received JSON bodies from 8,546 to 4,558 bytes. Requests and transport overhead are excluded. A delayed reply on the four-process transport without cancellation still produced eight repeats. The separate reboot trial recovered three more times in 12.86 seconds without repeats and reached 105.
- At 08:44:57 the third long run on its frozen earlier relay reached 17,220.35 continuous seconds. The 288 samples extend dev.36 by 85 readings. C observed 29 recoveries and 29 downloads with zero repeats. The measurements cover traffic, CPU, memory and disk across 287 intervals. Attempt 2 previously reached 24 hours. No attempt has reached 72 hours.
- The v0.9 guard and native three-process private P2P restart at 106 passed. In four wallet recoveries, B advanced the tip from 114 to 115 between two reads of the miner and the locked wallet. The [worker](lab/payment_moving.py) withheld confirmation and preserved the file. A fresh process recorded the active inclusion at 113 once, then a retry at 116 reused the receipt. C showed one 2.5 test QBIT debit and one fee of 2,910 satoshis. Both pending controls at 112 preserved the stale file and issued no confirmation.
- Two recoveries and both controls used loopback. Two recoveries used three Linux guests each on a single host. A new C-fork run replaced an interrupted attempt. No events from the incomplete trial were used. No cross-host or physical power-loss test ran. Consensus, allocation and daemon builds are unchanged.
- Node 24.22.3 passed 1,964 tests without failures or skips. All 72 standalone verifiers passed. Next, move the tip between B and the wallet during a single pair of reads. Refuse inconsistent views without changing the receipt, then verify the same inclusion and a single debit and fee on retry.

## 2026-12-24, 07:41 Singapore time · v0.12-dev.36 refresh the block locator and recover receipts at depth three

- The [relay](core/recovery-relay.mjs) finishes queued imports before asking another source for blocks. In the four-process comparison, delaying local import reduced repeated blocks from eight to zero and JSON response bodies from 8,546 to 4,555 bytes. Delaying the first network reply still produced eight repeats in both versions. A separate three-guest trial rebooted C and recovered from three further link outages over 14.20 seconds with zero repeats. The nodes agreed at 105.
- At 07:19:57 the existing supervisor had recorded 12,120.48 continuous seconds on its earlier relay. The 203 samples extend the previous snapshot by 43. All 21 recoveries matched 21 downloads and zero repeats. The poll report found at least three successful rounds in each interval. Only attempt 2 previously reached 24 hours. No run has reached 72 hours.
- The dedicated v0.9 daemon passed the loopback guard and three-process native P2P restart at 106. In four private wallet trials, A or C displaced the block B mined at 111. B mined the same return at 113. At 115, the [worker](lab/payment_depth.py) verified three confirmations with two reads of each peer and replaced the receipt once. At 116, another process reused the receipt for 113. C recorded one return debit of 2.5 test QBIT and one fee of 2,910 satoshis. Both pending controls at 112 withheld the receipt and preserved the file.
- Two successful trials used loopback and two each used three isolated Linux guests on one host. All six wallet guests powered down. The receipt workers ran on the host. No physical host failure or wallet guest reboot was tested. See the [trial instructions](core/P2P-BUILD.md#recover-after-three-confirmations).
- Node 24.22.3 passed all 1,898 tests, up from 1,839, with no skips. All 71 standalone JavaScript verifiers passed.
- Next, advance the tip between the worker's two pairs of reads. Require a refusal with the file unchanged when the views differ. A fresh retry must prove the same inclusion at 113, the new depth and one debit with one fee.

## 2026-12-24, 06:51 Singapore time · v0.12-dev.35 recover a payment confirmed before startup

- The [new worker](lab/payment_late.py) recovers the original return after B has already mined it at 113. It opens the receipt from 111 and checks the miner and a locked wallet twice without access to the previous reader's pending observations. It confirms the old block is inactive, matches the payment and current ledger, then replaces the receipt under lock. A fresh process rechecks both peers before reusing the same file.
- Six new private trials passed. A and C each created a competing branch on loopback and in three isolated Linux guests on one host. All four reconfirmations recorded one return debit of 2.5 test QBIT and one fee of 2,910 satoshis. Both loopback controls remained pending with no file replacement. All six guests powered down. Receipt processes used temporary storage on the host. Guest reboots, power cuts and cross-host recovery remain untested.
- The pinned v0.9 daemon passed the loopback guard and the native three-process restart at 106. Node 24.22.3 passed all 1,839 tests, up from 1,789, with no skips. All 70 standalone JavaScript verifiers passed. See the [reproduction steps](core/P2P-BUILD.md#start-recovery-after-block-113).
- At 06:36:58 attempt 3 had 9,541.19 continuous seconds, 160 samples, 16 recoveries and zero duplicate downloads. It extended the prior 122 samples by 38. The poll report counted 866 rounds with at least one valid source out of 881 after the first sample. Each of 159 intervals had 3–7 successful rounds. Baseline response bodies averaged 572 bytes per round. Only attempt 2 previously reached 24 hours. No run has reached 72 hours.
- Next, advance the tip beyond 113 before starting recovery. Require both peers to prove the original inclusion block remains active with increased confirmation depth. Preserve the block at 113 in the receipt and verify one debit and one fee across retries.

## 2026-12-24, 06:13 Singapore time · v0.12-dev.34 reconfirm a displaced return

- The [receipt worker](lab/payment_reconfirm.py) checks the pending return at 112 with the miner and a locked wallet. When B mines the original transaction at 113, both peers must confirm the same parent, block and payment. The worker replaces the file under lock, syncs the directory and checks the record before replying. A second process verifies both observations again and reuses the file.
- Six fresh trials passed. A and C each produced the competing branch on loopback and in three isolated Linux guests on one host. All four reconfirmations kept one debit of 2.5 test QBIT and one fee of 2,910 satoshis. Two loopback controls stayed pending with the old file unchanged and no receipt returned. All six guests powered down. The host ran the receipt processes on temporary storage. No guest reboot, physical power cut or cross-host recovery was tested. Four earlier runs stopped because a driver method shadowed the confirmation at 107. We corrected the method and excluded those incomplete runs.
- The pinned private v0.9 daemon passed the loopback guard and the native three-process restart at 106. Node 24.22.3 passed all 1,789 tests, up from 1,735 with no skips. All 69 standalone JavaScript verifiers passed. See the [private trial instructions](core/P2P-BUILD.md#reconfirm-the-pending-return-at-113).
- At 05:59:21 the v0.8 snapshot matched the running supervisor for attempt 3. It extended the previous 82 samples by 40 to 7,284.36 continuous seconds with 13 recoveries and no duplicate downloads. Download accounting matched eight downloads in the same sample and five in the following sample. At sample 92 all three tips already matched at 112. The counter appeared at sample 93. The resource comparison covers 17 intervals with recovery activity and 104 baseline intervals. Only attempt 2 has reached 24 hours. No run has reached 72 hours.
- Next, let B mine the payment before the worker starts. Require agreement on the original payment and its active block before replacing the receipt, then verify reuse with a single debit and fee.

## 2026-12-24, 05:31 Singapore time · v0.12-dev.33 check the saved receipt after a fork

- The [recovery reader](lab/payment_renew_check.py) asks B and a locked wallet about the original signed return after the writer dies at 111. On a higher-work branch at 112 the payment is pending. The reader preserves the journal and withholds the receipt. On the unchanged branch it returns the same receipt. Mismatched observations or a changed file stop the check.
- Six new private trials passed. A and C each produced the competing branch on loopback and in three isolated Linux guests on one host. Both loopback controls retained the original confirmation. A, B and C repeated their audits after the reader exited. C recorded one debit of 2.5 test QBIT and one fee of 2,910 satoshis. All six guests powered down. The host ran the receipt processes on temporary storage. Physical power cuts, guest reboots and separate hosts remain untested.
- The existing pinned v0.9 daemon passed the loopback guard and the native three-process restart at 106. Node 24.22.3 passed all 1,735 tests, up from 1,679, with no skips. All 68 standalone JavaScript verifiers passed. See the [reproduction steps](core/P2P-BUILD.md#check-a-synced-receipt-after-a-fork).
- At 05:19:14 the v0.8 observation matched attempt 3 with 4,877.13 continuous seconds, 82 samples, nine recoveries and no duplicate downloads. The previous 43 samples matched exactly. The new resource comparison separates 11 intervals with recovery activity from 70 baseline intervals. The first sample already included one recovery. Attempt 3 has reached neither 24 nor 72 hours. Attempt 2 previously passed 24 hours and then stopped.
- Next, have B confirm the pending return after height 112. Require the reader to confirm its new active block with both peers before replacing the receipt. A later retry must preserve the file without a second debit or fee.

## 2026-12-24, 04:52 Singapore time · v0.12-dev.32 recover a lost renewal reply

- The [private wallet exercise](lab/renew_reply_trial.py) now stops the writer under lock after syncing the directory at height 111. The caller receives no receipt. A [new process](lab/payment_renew_reply.py) opens the saved record and requires fresh agreement between B and a locked wallet on its exact payment and block. Recovery cannot publish a replacement. A, B and C then repeat the balance and ledger checks.
- Six fresh trials passed. A and C each mined a competing branch on loopback and in three isolated Linux VMs on one host. All four interrupted writers exited before replying. All four retries reused the same file. Two more loopback controls completed with matching first and second receipts. C recorded one return debit of 2.5 test QBIT and one fee of 2,910 satoshis in every trial. All six guest instances powered down. The host ran the receipt workers on temporary storage. Guest reboots, physical power loss and separate hosts remain untested.
- The existing guarded v0.9 daemon passed the loopback checks and native P2P restart at 106. [Reproduction steps](core/P2P-BUILD.md#recover-a-lost-renewal-reply-at-111) cover both topologies. A targeted test initially reused the same guest's boot identifier on fork C. The corrected test swaps identifiers only between different guests. Node 24.22.3 passed all 1,679 tests, up from 1,624, with no skips. All 67 standalone JavaScript verifiers passed.
- The [v0.8 snapshot tool](lab/soak-prefix.py) checked attempt 3 against the previous 13 samples. At 04:39:58 the 43 samples showed 2,521.45 continuous seconds, five recoveries and zero duplicate downloads. The previous prefix matched byte for byte. The additional 30 samples cover 1,801.09 seconds and three recoveries. The resource windows include traffic, CPU, memory and disk usage. Only attempt 2 previously reached 24 hours. Attempt 3 has not yet reached 24 or 72 hours.
- Next, displace the saved block at 111 before the retry. Require the reader to withhold the stale receipt and leave the record untouched without another debit or fee. Check that recovery still succeeds on the unchanged branch.

## 2026-12-24, 04:13 Singapore time · v0.12-dev.31 renew a displaced payment receipt

- The [receipt worker](lab/payment_renew.py) checks the miner and a locked wallet at 110 and 111. Both must agree that the original signed return moved from pending to confirmed on the same branch. It replaces the journal once and acknowledges only after syncing its directory. A fresh process checks both peers again and reuses the same file.
- Six new private trials passed. The two loopback renewals and two same-host three-VM renewals each showed one debit and one fee for C's return. All six guests powered down. The two loopback controls also recovered the payment at 111 but left the old record at 109. These runs used temporary storage and process termination. Guest reboots, physical power loss and separate hosts remain outside the evidence.
- Node 24.22.3 passed all 1,624 tests, up from 1,550, and all 66 standalone JavaScript verifiers passed. The existing guarded daemon passed the loopback checks and the separate native P2P restart at 106. [Reproduction steps](core/P2P-BUILD.md#renew-a-displaced-receipt-at-111) cover both topologies.
- The v0.8 supervisor for attempt 2 was no longer running. Its last sample at 03:21:32 showed 101,100.28 continuous seconds, 1,686 samples and 169 recoveries. [Offline replay](lab/soak-interruption.py) checked the entire series including the first 24 hours. The exact stop time and cause are unknown. Attempt 3 started separately after the stop check. At 04:09:57 its first 13 samples showed 720.36 seconds, two recoveries and no duplicate downloads. The new 24-hour checkpoint and the 72-hour goal remain open.
- Next, stop the worker after the directory sync at 111 and before the caller receives its reply. Check that a fresh worker confirms the same file and that the original attempt issued no premature receipt. Require one return debit, one fee and no new payment.

## 2026-12-24, 03:11 Singapore time · v0.12-dev.30 recover the miner's pending payment

- The [new private exercise](lab/pool_trial.py) isolates B after the fourth reorganization and kills its daemon. B returns at 110 with an empty pool and the same UTXO set. C previews and explicitly relays the existing signed return from its locked wallet. The peers record 5,428 transaction bytes from C to B before A reconnects. All three agree at 111. C records one outgoing payment of 2.5 test QBIT and one fee of 2,910 satoshis.
- Six fresh trials passed. A and C each created the competing branch on loopback and in three isolated Linux VMs. All six guests powered down. Two further loopback controls stopped at 110 with the transaction pending. The reader withheld the old receipt in all six cases. This tested process loss on one host with temporary memory storage. Host power loss, guest reboots and separate physical hosts remain untested.
- Node 24.22.3 passed 1,550 tests, up from 1,538, with no skips. All 65 standalone JavaScript verifiers passed. The existing guarded daemon passed the loopback guard and native P2P restart at 106. The [reproduction steps](core/P2P-BUILD.md#recover-a-lost-transaction-pool-at-110) cover both topologies and offline replay.
- At 03:02:33 Singapore time, v0.8 attempt 2 recorded 99,960.55 continuous seconds, 1,667 samples and 167 recoveries. After the first sample the follower received 166 blocks across 166 outages with zero duplicate downloads. All 1,441 samples through the first day matched. The 72-hour run continues separately.
- Next, update the displaced journal using fresh confirmation from B and a locked wallet at 111. Check that a retry reuses the updated receipt without another debit or fee, and that disagreement leaves the old file untouched.

## 2026-12-24, 02:31 Singapore time · v0.12-dev.29 withhold a receipt after a fourth fork

- A competing branch displaced the payment in block 109 after the writer died and before recovery began. At 110 the [reader](lab/payment_resume.py) asked B and a locked wallet for fresh observations, found the original signed return pending and exited 77 without acknowledging or changing the file. C submitted one return of 2.5 test QBIT with one 2,910-satoshi fee.
- Six fresh trials passed. A and C each produced the fourth fork on loopback and in three isolated Linux guests on one host. All six guests powered down. In both loopback controls, 109 remained active and the same reader synced the directory before issuing the receipt. A host power cut and separate physical hosts remain untested.
- Node 24.22.3 passed all 1,538 tests, up from 1,486. All 64 standalone JavaScript verifiers passed. The loopback guard and private P2P restart at 106 passed on the existing guarded build. The [reproduction guide](core/P2P-BUILD.md#replace-block-109-during-recovery) covers the two outcomes and offline verification.
- The v0.8 interval at 02:20:32 Singapore time covered 97,440.29 continuous seconds, 1,625 samples and 163 recoveries in attempt 2. After the first sample the follower received 162 blocks across 162 outages with zero duplicate downloads. The first 1,441 samples matched the 24-hour checkpoint. The 72-hour run continues independently.
- Next, interrupt a node with the original payment pending at 110. Verify recovery after loss of its in-memory pool. Check the signed bytes, a single debit and fee, and the absence of a receipt until the active chain confirms the payment again.

## 2026-12-24, 01:46 Singapore time · v0.12-dev.28 recover an interrupted payment update

- The writer stopped after it replaced the record for 107 with the confirmation at 109. It died before syncing the directory or issuing a receipt. A [new process](lab/payment_resume.py) checked the original return with B and a locked wallet, synced the directory and issued the receipt without rewriting the file. C sent 2.5 test QBIT once and paid one 2,910-satoshi fee.
- Six fresh trials passed. Both A and C produced competing branches in the two loopback interruption trials and two isolated three-VM trials. All six guest instances powered down. Two additional loopback controls completed the update without interruption. These trials used a temporary memory filesystem on one host. Power cuts and separate physical hosts remain untested.
- Node 24.22.3 passed all 1,486 tests, up from 1,428. All 63 standalone JavaScript verifiers passed. The loopback guard and native P2P restart at 106 passed on the existing private build. The [reproduction steps](core/P2P-BUILD.md#recover-after-rename-at-109) cover the interrupted and uninterrupted paths.
- The v0.8 snapshot at 01:37:50 Singapore time recorded 94,877.68 continuous seconds, 1,582 samples and 159 recovery cycles in attempt 2. After the first sample, the follower received 158 blocks across 158 outages with no duplicate downloads. All 1,441 samples through the first day still matched. The 72-hour run continues.
- Next, displace block 109 while the writer is interrupted. Require fresh evidence from both peers, withhold the stale receipt and check for a single payment with no extra fee.

## 2026-12-24, 01:11 Singapore time · v0.12-dev.27 confirm a displaced payment again

- B mined the original 2.5 test QBIT return from its pool at height 109 after a third reorganization. The [worker](lab/payment_settle.py) checked B and a locked wallet at 108 and again at 109. It replaced the saved 107 only after agreement and issued the receipt after directory sync. C had one outgoing payment, a 2,910-satoshi fee and no pending balance.
- Ten fresh trials passed. Both competing peers exercised settlement at 109 and refusal at 108 on loopback and in three isolated Linux VMs. Two more loopback controls kept the original 107 active and reused the receipt at 108. All twelve trial guests powered down. The private P2P restart at 106 and loopback guard passed on the existing binary. The trials used temporary memory on one host. Separate machines and power cuts remain untested.
- Node 24.22.3 passed 1,428 tests, up from 1,380, with no skips. All 62 standalone JavaScript verifiers passed. The previous six-case replay also passed with current guest code. The [reproduction guide](core/P2P-BUILD.md#confirm-the-return-after-a-third-reorganization) covers the new trial and the separately supplied pinned Core archive.
- The v0.8 snapshot at 01:01:33 Singapore time recorded 92,700.38 continuous seconds, 1,546 samples and 155 recoveries in attempt 2. The 154 recoveries after the first sample added 154 blocks with zero duplicate downloads. The 1,441 first-day samples still matched. The 72-hour test continues separately.
- Next, interrupt the update at 109 after the rename and before directory sync. Require fresh evidence from both peers, a synced journal and one active return without a second debit or fee before issuing a receipt.

## 2026-12-24, 00:26 Singapore time · v0.12-dev.26 refuse a displaced payment receipt

- The [reader](lab/payment_advanced.py) now distinguishes two branches at height 108. After the writer died, a competing peer replaced block 107. The reader required matching evidence from B and a locked wallet. It withheld the receipt, reported the original return as pending and exited 77. The journal and signed transaction stayed unchanged. No second payment was submitted.
- Both competing peers passed in loopback processes and in three isolated Linux VMs on one physical host. All six trial guests powered off. The two process controls kept the original 107 active. Both returned the same receipt with two confirmations. The separate v0.9 guard and native P2P restart at 106 passed with the existing private build.
- Node 24.22.3 passed 1,380 tests, up from 1,337. All 61 standalone JavaScript verifiers passed. The [reproduction steps](core/P2P-BUILD.md#check-a-receipt-on-competing-branches) cover both outcomes. These runs used temporary memory and did not test host power loss or separate physical hosts.
- At 00:18:33 Singapore time the v0.8 stability run had reached 90,120.87 continuous seconds, 1,503 samples and 151 recovery cycles. The 150 recoveries after the first reading added 150 blocks with zero duplicate downloads. The original first-day checkpoint matched all archived samples. Only attempt 2 counts. The 72-hour test remains in progress.
- Next, have B mine the original pending return after the third reorganization. Require independent confirmation of the new active inclusion before replacing the journal. Check that there is one submission, one active payment, no pending balance and no additional fee.

## 2026-12-23, 23:47 Singapore time · v0.12-dev.25 recover a receipt after another block

- The [new reader](lab/payment_advanced.py) separates the original inclusion block from the current tip. B mined block 108 after the writer died with a synced journal at 107. B and a locked wallet independently confirmed the original transaction in active block 107. Recovery returned the existing receipt with two confirmations without rewriting the journal or sending the payment again.
- Both fork directions passed on loopback and in three isolated Linux guests on one physical host. All six trial guests shut down. Two fresh process controls held the tip at 107 and recovered with one confirmation. The separate v0.9 loopback guard and native P2P restart at height 106 passed on the existing guarded build. Node 24.22.3 passed 1,337 tests, up from 1,293. All 60 standalone JavaScript verifiers passed.
- The v0.8 snapshot at 23:39:34 Singapore time on 23 December 2026 recorded 87,781.76 continuous seconds and 147 recoveries. The first-day prefix matched the existing 1,441 samples. The 146 recoveries after the initial reading added 146 blocks and zero duplicate downloads. Only attempt 2 counts. The 72-hour target remains open.
- [Reproduce the trial](core/P2P-BUILD.md#recover-a-receipt-after-the-next-block) on the isolated network. It holds the tip at 108 during recovery and uses temporary memory for the journal. It does not cover power failure or separate physical hosts.
- Next, let a competing branch replace block 107 before recovery starts. Require the reader to reject the stale receipt, preserve the file and make no second submission.

## 2026-12-23, 23:24 Singapore time · v0.12-dev.24 first continuous day and a recovered receipt

- The v0.8 first-day checkpoint passed at 23:16:32.989 Singapore time. Attempt 2 recorded 86,400.31 continuous seconds across 1,441 samples and 144 recovery cycles with zero duplicate downloads. The first reading followed one recovery, so the resource interval covers 143 additional cycles. Attempt 1 contributed no time. The 72-hour target remains open.
- The new [offline day verifier](lab/SOAK-ATTEMPTS.md#verify-the-first-day) recomputes timing and resource usage from the sanitized sample prefix. Two exports matched byte for byte. The live supervisor stayed active. The 23:19:33 snapshot recorded 86,580.36 seconds.
- The [new payment trial](core/P2P-BUILD.md#recover-a-lost-receipt-after-directory-sync) interrupted the writer after directory sync at height 107. A fresh reader checked B and the locked wallet and acknowledged the same journal without writing it or resubmitting the return. All peers agreed after two reorganizations.
- Both fork directions passed on loopback and in three isolated Linux VMs on one physical host. The six trial guests powered off. Two more loopback controls checked the normal writer path. The independent v0.9 guard and native P2P restart at 106 passed. Node 24.22.3 passed 1,293 tests, up from 1,241. All 59 standalone JavaScript verifiers passed.
- The tip stayed at 107 during recovery. The journal used temporary memory on the host. Cross-host failures and power loss remain untested. Next, advance the tip before the reader starts. Require proof that block 107 remains on the active chain before acknowledging the same record, without a new publication or payment.

## 2026-12-23, 22:45 Singapore time · v0.12-dev.23 payment reconfirmation after two reorganizations

- The [reconciliation trial](core/P2P-BUILD.md#reconfirm-the-pending-return) extends the former stopping point at 106. After a cold reader refused the inactive confirmation, a new worker queried B and a locked wallet before and after B mined the return at 107. It checked the same signed payment and parent, replaced the old journal under lock and acknowledged it after directory sync and a final file check.
- Four new trials passed. Each submitted the return once. All nodes agreed on the tip and UTXO set. A and C held 45.49997090 and 4.49997090 spendable test QBIT, with zero pending. Both fork directions ran as local processes and in three isolated Linux VMs on one physical host. All six trial guests shut down.
- Node 24.22.3 passed 1,241 tests, up from 1,206. All 58 standalone verifiers passed. Negative tests cover stale observations, incorrect balances, lock contention, file swaps and sync errors. The separate v0.9 guard and P2P control passed through restart at 106.
- At 22:38:33 Singapore time the independent v0.8 stability test had recorded 84,120.61 continuous seconds in 1,403 samples on attempt 2. The sample interval recorded 140 outages, 140 received blocks and no duplicates. Both resource windows matched the original samples. The 24-hour and 72-hour checkpoints remained open.
- The recovery workers used a shared memory filesystem on one host. Power loss and cross-host failures remain untested. Next, interrupt the worker after syncing the new record but before the receipt arrives. Require a fresh reader to verify the active block and reuse the same file without another publication or payment.

## 2026-12-23, 22:06 Singapore time · v0.12-dev.22 second reorganization during recovery

- The [new private trial](core/P2P-BUILD.md#check-for-a-second-reorganization) changes the active branch after both recovery workers die before directory sync. Only the disconnected regtest peer temporarily invalidated block 105. B and the other wallet adopted the higher-work branch over P2P.
- Four trials passed. A and C each produced the fork in one loopback run and one three-VM run. The guests used isolated mutual TLS links on one physical host. All six trial guests shut down. At 106, all peers agreed on the tip, UTXO set and pending signed return. Each trial submitted the return once. A fresh reader checked B and the locked wallet, reported `displaced` and exited with status 77. It left the stale confirmation unchanged and did not acknowledge it.
- All 1,206 Node 24.22.3 tests and all 57 standalone verifiers passed. The previous version recorded 1,174 tests. The new tests cover conflicting or incomplete replies, lock contention, identical file replacement, mixed revisions and false acknowledgements. The separate v0.9 guard and native P2P checks passed through restart at height 106.
- At 21:59:33 Singapore time the separate v0.8 stability run had recorded 81,780.76 continuous seconds across 1,364 samples on attempt 2. The sample interval recorded 136 outages, 136 received blocks and zero duplicates. Both resource windows matched the raw samples. The 24-hour and 72-hour checkpoints remain open.
- The host, harness and nodes stayed online. The recovery processes shared a temporary memory filesystem. Power loss and cross-host faults remain untested. Next, let B mine the same pending payment again and require matching miner and locked wallet observations before replacing the stale record. Acknowledge only after directory sync, with one submission throughout.

## 2026-12-23, 21:43 Singapore time · v0.12-dev.21 cold restart after two interrupted recoveries

- The [private recovery trial](core/P2P-BUILD.md#restart-after-both-recovery-processes-exit) interrupts both contenders before directory sync. The first replaces the intent. The second verifies that confirmation. Neither replies. A fresh process opens the saved confirmation in `--confirm-only` mode, queries B and the locked wallet, syncs the directory and acknowledges the same file. It cannot publish a new confirmation or submit a payment.
- Four new trials passed with A and C mining the competing branch. Two used loopback processes. Two used three isolated Linux guests each on one physical host. All six trial guests shut down. Each trial submitted one return, reconfirmed at 105. B read block 105 once across four checks. The separate v0.9 guard and native P2P test passed through restart at 106.
- All 1,174 Node 24.22.3 tests and all 56 standalone verifiers passed. The previous release recorded 1,159 tests. New cases withhold success for a pending record, displaced block, file replacement, missing or conflicting reply and failed directory sync. The verifier pins the older recovery scripts in pairs and checks fresh payment identities across trials.
- The v0.8 stability run continued separately. At 21:38:33 Singapore time, attempt 2 had recorded 80,520.82 continuous seconds across 1,343 samples. The sample interval recorded 134 outages, 134 received blocks and no duplicates. Both resource windows matched the raw samples. The 24-hour and 72-hour checkpoints remain open.
- Recovery workers shared a temporary memory filesystem on one host. The harness, nodes and index remained live. Power loss and cross-host failures remain untested. Next, change the active branch while the recovery processes are down. Require the fresh reader to reject a displaced confirmation without changing the record or resubmitting the return.

## 2026-12-23, 21:25 Singapore time · v0.12-dev.20 recovery before directory sync

- The [private harness](core/P2P-BUILD.md#interrupt-the-confirmation-writer) now kills the writer after the confirmation replaces the payment intent and before directory sync. The lock remained exclusive and neither process had acknowledged the payment. The survivor verified the file, synced the directory and acknowledged it without publishing the record again. The recovery worker also detects a byte-identical file replacement during sync.
- Four takeover trials passed on competing branches mined by A and C. Each return was submitted once and reconfirmed at 105. Two runs used loopback processes. Two used three isolated Linux guests each on one physical host. All six trial guests powered down. Two additional process controls without fault injection each produced one publication and one reuse. The separate v0.9 guard and native P2P run passed through restart at 106.
- Node 24.22.3 passed 1,159 tests, up from 1,147. All 55 standalone verifiers passed. The archive verifier accepts the original dev.19 source hashes as a pair and rejects mixed revisions. Tests also cover failed directory sync by the writer or survivor and lock probes against unlocked and shared directories.
- At 21:19:33 Singapore time, v0.8 attempt 2 had recorded 79,380.67 continuous seconds in 1,324 samples. The sample interval recorded 132 outages, 132 received blocks and zero duplicates. Both resource windows matched the sample journal. The 24-hour and 72-hour checkpoints remain open.
- Both contenders shared a temporary directory on the host. The nodes, harness and miner index remained live. Power loss and cross-host failures remain untested. Next, interrupt the survivor before its directory sync. Require a cold restart to verify the record against fresh observations, sync the directory and finish without another write or payment.

## 2026-12-23, 21:03 Singapore time · v0.12-dev.19 concurrent recovery of one payment

- Two [private recovery processes](core/P2P-BUILD.md#recover-one-payment-concurrently) open the same unresolved journal after the original supervisor is killed. Each independently queries B and the locked wallet. The harness makes both encounter a busy lock and verifies that neither has published a decision before it releases the lock.
- One process atomically published the confirmation and one reused it after checking its own observations. Both reported the same digest and file identity. The original signed return was submitted once, and B read block 105 once across three index refreshes.
- Four new trials passed, two on loopback and two with three isolated Linux guests each on one physical host. Both competing branches were exercised. All six trial guests powered down. The v0.9 guard and a separate native P2P run passed through restart at 106.
- Node 24.22.3 passed all 1,147 tests, up from 1,128. All 54 standalone verifiers passed. New tests exercise two and three contenders, lock timeout, sync failures, replaced records and inconsistent observations.
- At 20:58:33 Singapore time the second v0.8 run had recorded 78,120.89 continuous seconds over 1,303 samples. The sample interval recorded 130 outages, 130 received blocks and zero duplicates. Full and recent CPU, memory, network and disk summaries matched the sample journal. The 24-hour and 72-hour checkpoints remain open.
- The recovery processes shared a local directory. The nodes, miner index and harness remained live at the final tip. Cross-host faults and power loss remain untested. Next, kill the publishing process between atomic replacement and directory sync. Require the surviving contender to sync and acknowledge the same confirmation without another submission or write.

## 2026-12-23, 20:21 Singapore time · v0.12-dev.18 recovering a lost confirmation reply

- The [private payment supervisor](core/P2P-BUILD.md#recover-a-lost-confirmation-reply) can reopen either an unresolved return or a confirmation at 105. A confirmation already on disk must match fresh miner and locked wallet observations before the process replies. It leaves the record unchanged.
- The harness withheld one wallet reply and killed the original supervisor. A second process wrote the confirmation and stopped after syncing the directory. The harness verified the record and empty reply pipe, then killed that writer. A third process returned success after two fresh reads. Each trial submitted the return once and wrote one confirmation. B read block 105 once in three checks.
- Four new trials passed, two with loopback processes and two with three isolated Linux guests each on the same physical host. All six trial guests powered down. The v0.9 guard and a separate native P2P run passed through restart at 106.
- Node 24.22.3 passed all 1,128 tests, up from 1,111. All 53 standalone verifiers passed. New tests cover sync ordering, file and directory sync failures, repeated recovery, conflicting blocks, unsafe journal replacement and old observations presented as fresh reads.
- At 20:16:33 Singapore time the second v0.8 run had recorded 75,600.58 continuous seconds over 1,261 samples. The sample interval recorded 125 outages, 125 received blocks and zero duplicates. CPU, memory, traffic and disk summaries matched the full and recent sample windows. The 24-hour and 72-hour checkpoints remain open.
- The harness, index and nodes stayed live and the final tip stayed at 105. Host power loss and cross-host faults remain untested. Next, start two independent recovery processes against one unresolved intent. Require one confirmation write, no further submission and consistent recovery by the second process.

## 2026-12-23, 19:46 Singapore time · v0.12-dev.17 restarting the payment supervisor

- The [private harness](core/P2P-BUILD.md#restart-the-payment-supervisor) now interrupts the payment supervisor itself. It withholds the wallet reply after B has answered at height 105, sends SIGKILL and closes both pipes. The original intent remains unresolved.
- The replacement starts with the journal path and wallet role. It reads the identity from disk, then queries B and the locked wallet. Both must agree on the payment, active block and UTXO set before confirmation. B refreshed the pool and chain with zero additional block reads. No trial resubmitted the return.
- Four new trials passed on both competing branches, two with loopback processes and two with three independent Linux guests each on one host. All six trial guests powered down. The v0.9 startup guard and a separate native P2P run passed, including restart at height 106.
- Node 24.22.3 passed all 1,111 tests, up from 1,098. All 52 standalone verifiers passed. New cases cover repeated interruption, pipe closure, stale and inconsistent replies, journal replacement and the distinction between terminating an observer and terminating its supervisor.
- At 19:41:34 Singapore time the second v0.8 run had recorded 73,501.36 continuous seconds over 1,226 samples. The sample interval recorded 122 outages, 122 received blocks and zero duplicates. The full and recent CPU, memory, network and disk counters matched the sample journal. The 24-hour and 72-hour checkpoints remain open.
- The harness and nodes stayed live and the final tip stayed stable. Power loss and cross-host faults remain untested. Next, interrupt the supervisor after it durably records a confirmation but before it acknowledges the write. Reopen the confirmed journal without another submission or a second confirmation write.

## 2026-12-23, 19:24 Singapore time · v0.12-dev.16 restarting an interrupted payment check

- The [private supervisor](core/P2P-BUILD.md#restart-an-interrupted-payment-check) now kills the payment observer after B replies at 105 and before the wallet response reaches the observer. It discards that response and checks that the unresolved intent is unchanged. A new interpreter reopens the journal and queries both nodes through fresh pipes. Only the new pair records a confirmation.
- The first loopback and guest runs exposed a six-observation limit in the miner's lab index check. The updated check refreshes the live chain and pool at the same tip. B reads one new block before interruption and zero additional blocks on recovery. The replay requires the new index digest while retaining the previous digests for historical runs.
- Four corrected trials passed, two using loopback processes and two using three independent Linux guests each on one physical host. Each submitted the signed return once. All six trial guests powered down. Separate v0.9 startup guard and native P2P checks passed through restart at 106.
- Node 24.22.3 passed all 1,098 tests, up from 1,082. All 51 standalone verifiers passed. The new tests cover discarded replies, journal replacement, interrupted pipes, recovery after a failed refresh and rejection of a competing final tip.
- At 19:18:33 Singapore time the second v0.8 run had recorded 72,120.35 continuous seconds across 1,203 samples. The sample interval recorded 120 outages, 120 received blocks and zero duplicates. CPU, memory, network and disk summaries matched the sample journal. Both duration checkpoints remain open.
- The supervisor and all three nodes stayed available, with the final tip stable at 105. Power loss and cross-host failure remain untested. Next, interrupt the supervisor itself and recover without its in-memory state. Require an unchanged intent and new responses from both nodes before recording confirmation, with no repeat submission.

## 2026-12-23, 18:41 Singapore time · v0.12-dev.15 stopping after one inconsistent retry

- The [private observer](core/P2P-BUILD.md#stop-after-a-second-tip-change) now defers a payment decision when the chain changes during its only retry. A reorganization split the first pair of reads across heights 103 and 104. B mined the original return while the second pair was in progress, splitting it across 104 and 105. Both attempts left the journal untouched. A new observer queried both nodes at 105 and recorded one confirmation.
- Four live trials passed, two with loopback processes and two with three isolated Linux guests on one physical host. A and C each mined the competing branch in both environments. Each trial submitted the return once. All six trial guests powered down. Separate v0.9 guard and native P2P checks passed through restart at 106.
- Node 24.22.3 passed 1,082 tests, up from 1,066. All 50 standalone verifiers passed. Replay checks require a fresh final wallet response even if it matches the previous response byte for byte.
- At 18:36:33 Singapore time, v0.8 attempt 2 had recorded 69,600.34 continuous seconds over 1,161 samples. The sample interval recorded 115 outages, 115 received blocks and zero duplicates. CPU, memory, network and disk summaries matched the samples. The 24-hour and 72-hour checkpoints remain open.
- The supervisor remained available and the final two reads saw a stable tip. Power loss and cross-host faults remain untested. Next, interrupt the final observer after B replies and before the wallet responds. Require an unchanged journal and two new reads after restart, with no new submission.

## 2026-12-23, 18:20 Singapore time · v0.12-dev.14 checking a payment across a tip change

- The [private observer](core/P2P-BUILD.md#change-the-tip-between-reads) requests the wallet after seeing B's confirmation at 103. A competing branch displaces that block while the request is open. The wallet responds at 104. The observer leaves the unknown journal untouched. A new process queries both nodes again, records pending at 104 and a final observer confirms the original return at 105.
- Four live trials passed with A and C alternating as the competing miner. Two used loopback processes and two used three isolated Linux guests on a single host. Each return was submitted once. All trial guests powered down. The v0.9 guard and three-process native P2P checks passed through restart at 106.
- Node 24.22.3 passed all 1,066 tests, up from 1,053. All 49 standalone verifiers passed. The new replay checks distinguish a fresh wallet read from reuse of an earlier response with identical contents.
- At 18:16:33 Singapore time, v0.8 attempt 2 had recorded 68,400.88 continuous seconds over 1,141 samples. The first-to-last interval recorded 113 outages, 113 received blocks and zero duplicates. The resource summary matched the source samples. The 24-hour and 72-hour checkpoints remain open.
- A second tip change during the retry was checked only with historical fixtures. Next, move the tip again during the live retry. Require a bounded number of fresh reads and no write or submission on disagreement. The current host supervisor stays available. Power loss and physical host separation remain untested.

## 2026-12-23, 18:05 Singapore time · v0.12-dev.13 revoking a displaced confirmation

- The [private fork observer](core/P2P-BUILD.md#revoke-a-displaced-confirmation) now reconciles the original signed return against B's index and the locked wallet that saw the first confirmation. It drops the old height and block hash together when the higher-work branch wins. The pending record survived SIGKILL after the directory sync and before acknowledgement.
- Four live trials passed. A and C each built a competing branch once with loopback processes and once with three isolated Linux guests on one host. The original return was confirmed at 103, pending at 104 and confirmed on the replacement branch at 105 without another send. All trial guests powered down. Separate v0.9 guard and native relay checks passed through restart at 106.
- Node 24.22.3 passed 1,053 tests, up from 1,040. All 48 standalone verifiers passed. The fixture tests include a competing write while a wallet reply is pending.
- At 18:01:33 Singapore time, v0.8 attempt 2 recorded 67,500.33 continuous seconds across 1,126 samples. The first-to-last sample interval recorded 112 outages, 112 received blocks and zero duplicates. CPU, memory, interface and disk counters matched the sample log. Neither 24 nor 72 hours had elapsed.
- Each observer used a pair of snapshots from a stable tip. The supervisor stayed alive throughout. No physical host failure or power loss was tested. Next, change the tip between reads, reject the mixed snapshots without a journal write or submission, then read both nodes again and reconcile.

## 2026-12-23, 17:07 Singapore time · v0.12-dev.12 checking a return mined during controller downtime

- The [private payment lab](core/P2P-BUILD.md#mine-during-controller-downtime) lets B mine while both controllers are down. Before replacing the unknown journal, the next inspector checks B's indexed outputs and C's locked wallet against the original transaction ID, signed digest, active block and UTXO set.
- Six live trials passed. Three used loopback processes and three used isolated Linux guests on a single host. Four recorded a single active confirmation at 105 and two stayed unknown at 104. None submitted again. Three further process runs repeated the earlier immediate recheck. Separate v0.9 guard and relay checks passed, including reorganization and restart at 106.
- The default Node 24.22.3 run passed 1,040 tests. All 47 standalone verifiers passed. An earlier run with a shared memory temporary root failed 13 backup checks. The standard temporary directory worked without changing wallet permissions or checks.
- At 17:04:32, v0.8 attempt 2 had logged 64,080.28 continuous seconds across 1,069 samples. The first-to-last interval recorded 106 outages, 106 received blocks and no duplicates. The 24-hour and 72-hour checkpoints are still open.
- The supervisor stayed available and the active tip was stable during both final reads. No power loss or cross-host trial took place. Next, displace the newly recorded confirmation with a higher-work branch. Require the journal to drop the stale block reference, preserve the original signed identity and avoid a resend until the payment is independently reconciled.

## 2026-12-23, 16:26 Singapore time · v0.12-dev.11 recovering after a lost miner reply

- The [private lab](core/P2P-BUILD.md#lose-the-miner-reply) now kills the original payment controller after submission and its successor before it sees B's reply. A fresh inspector reads the unknown journal and queries B again. It receives no expected outcome and has no submission step.
- Six new trials passed. Three used loopback processes and three used isolated Linux guests on one host. All six verified the fresh read without another send. Four matching receipts led to one active confirmation at height 105. Two empty controls stopped at 104 with an unchanged journal. Three additional process runs repeated the earlier single interruption with the current scripts.
- All 1,019 tests on Node 24.22.3 and all 46 standalone verifiers passed. The controller runs on the lab host. The supervisor remained alive and enforced a stable chain during the reads. Native binaries, consensus and wallet defaults are unchanged. No power-loss or cross-host run took place.
- At 16:24:32 the separate v0.8 attempt had recorded 61,680.28 continuous seconds. Its first-to-last sample interval covered 102 outages, 102 received blocks and 0 duplicates. The 24-hour and 72-hour targets remain open.
- Next, let B mine the pending return while the recovery process is down. On restart, verify the transaction and its active block independently before recording confirmation. A missing pool entry alone must never trigger a resend or establish confirmation.

## 2026-12-23, 15:26 Singapore time · v0.12-dev.10 recovering the payment controller

- The [isolated payment lab](core/P2P-BUILD.md#restart-the-payment-controller) now kills the controller after C submits the original signed payment and before a response reaches the controller. Its replacement opens a private journal and asks B for fresh evidence. The supervisor and node connections survive the interruption.
- Six checkout runs passed. Three used independent loopback processes and three used three isolated Linux guests on one host. No restart sent a second request. Four resumed streams delivered the original 5,428-byte message and reconfirmed at 105. Two discarded streams left the journal unchanged at 104.
- All 1,003 tests on Node 24.22.3 and all 45 standalone verifiers passed. The tests include competing starts, unsafe files, a changed intent and a second controller interruption. The lab used temporary storage. Host power loss and separate physical machines remain untested. Native wallet defaults and consensus are unchanged.
- At 15:24:32 the v0.8 second attempt had recorded 58,080.25 continuous seconds. Its first-to-last sample interval covered 96 outages, 96 received blocks and 0 duplicates. The 24-hour and 72-hour targets remain open.
- Next, restart when B already has the payment. Read it again from B, match the original signed bytes and sender counters, and require one active confirmation without a second submission. Leave delivery unresolved if either side disagrees.

## 2026-12-23, 14:44 Singapore time · v0.12-dev.9 checking the sender before a retry

- The [private relay lab](core/P2P-BUILD.md#payment-after-the-last-empty-check) handles the original payment crossing the replacement link after B's last empty check. C checks the signed bytes and the pinned peer's counters just before a fallback. Outbound traffic cancels the second call. Only B's independent receipt establishes delivery.
- Six trials passed on three loopback processes and on three isolated Linux guests sharing a host. Four controlled delays required one call. Two idle-link controls required two. Each transferred 5,428 transaction message bytes once and reached 105 with one active confirmation, a fee of 2,910 satoshis for the return and 4.49997090 test QBIT in change. A separate three-process run confirmed the earlier pre-check behavior.
- The startup diagnostic captured a deliberate early exit on an occupied loopback port, then verified clean startup and shutdown on the released port. It does not explain the original dev.8 failure. The independent dev.15 payer issue also remains open.
- All 981 Node tests and 44 standalone verifiers passed. The adapter delayed the request and withheld the reply. The native binaries and wallet defaults remained unchanged. The check and the RPC are separate operations. The fixed traffic threshold applies only to the dedicated test connection.
- At 14:41:32 the v0.8 second attempt had recorded 55,500.28 continuous seconds. The first-to-last sample interval covered 92 outages, 92 received blocks and 0 duplicate downloads. Both the 24-hour and 72-hour targets remain open.
- Next, interrupt the controller after a send with an unknown outcome. Recover from a minimal non-secret record, require a fresh miner receipt before declaring delivery and never repeat a submission solely because the controller restarted.

## 2026-12-23, 14:07 Singapore time · v0.12-dev.8 cancelling a redundant retry

- The [relay controller](core/P2P-BUILD.md#late-payment-on-a-replacement-connection) now suppresses a second submission if the miner independently matches the original transaction ID, signed digest and traffic on the replacement connection at its final recheck. The new private fault delays the first dispatch until that link has been observed for at least 15 seconds. The wallet remains locked.
- Six settlement trials passed, three with loopback processes and three with independent Linux guests on one host. Four delayed trials needed one submission. Two empty-pool controls used two. Each transferred 5,428 transaction message bytes once and reached height 105 with one active confirmation, a return fee of 2,910 satoshis and 4.49997090 test QBIT in change. A separate default check stopped at 104 with delivery unknown and no additional submission.
- All 958 Node tests and 43 standalone verifiers passed. The real P2P transfer followed a controlled dispatch delay and a deliberately withheld local reply. The ordinary positive recheck was exercised with in-memory inputs. Native binaries, wallet defaults and consensus rules were unchanged. The dev.15 payer issue remains open.
- At 14:05:32 the independent v0.8 second attempt had recorded 53,340.32 continuous seconds. The sample interval covered 88 outages, 88 received blocks and 0 duplicate downloads. Both 24 and 72 hours remain unverified.
- Next, cover delivery after the miner's final empty read but before the fallback reaches Core. Require the sender to stop on changed peer traffic, reconcile the original payment at B and prove a single active confirmation. Keep the no-fallback case unresolved without a receipt.

## 2026-12-23, 13:26 Singapore time · v0.12-dev.7 disconnecting before delivery

- The [private relay lab](core/P2P-BUILD.md#disconnect-before-delivery) can discard C's paused link before B receives the pending return. With the local retry reply withheld, both peers observe zero connections and then higher peer IDs. B checks its empty pool twice on each link, with a separate 15-second observation on each. C stays locked and A stays isolated.
- Six trials passed across three loopback processes and three mutually authenticated Linux guests on one physical host. The two controls stopped at 104 with delivery unknown, one local call and no transaction transfer. Four explicit reannouncements used a second local call with identical signed bytes. Each transferred 5,428 transaction message bytes once, reached 105 with one active confirmation and preserved the original fee and change. Two additional process runs verified the existing after-arrival and same-link procedures.
- All 943 Node tests and 42 standalone verifiers passed. The new lab flag requires full spelling. The live peer disconnect used an intentionally withheld local reply. The controller remained alive. Native wallet and consensus behavior did not change. Natural RPC failures, power loss and cross-host operation remain unverified. The intermittent dev.15 payer issue remains open.
- At 13:20:33 the separate v0.8 second attempt had recorded 50,640.36 continuous seconds. Its first-to-last sample interval covered 84 outages, 84 received blocks and zero duplicates. Neither the 24-hour nor the 72-hour checkpoint has been verified.
- Next, inject a late delivery on the new connection before B's final recheck. Require the controller to cancel the second submission after B independently matches the payment. Verify that the return confirms once and preserves the fee and change amount.

## 2026-12-23, 13:03 Singapore time · v0.12-dev.6 recovering a receipt after a disconnect

- The [private peer lab](core/P2P-BUILD.md#recover-a-receipt-after-a-disconnect) can disconnect C and B after a transaction arrives and before B identifies it. A stays isolated until B checks the original transaction ID and digest of the signed bytes on a fresh connection. A successful local retry, byte counts and a new connection each leave delivery unresolved.
- Six new trials passed, three on loopback processes and three on isolated Linux guests sharing a host. All withheld the reply to C's only retry. Four cut the link after 5,428 transaction bytes. Both sides observed zero connections and then new peer IDs. B retained the transaction and verified it without a second transfer. Two controls kept the original link. Each trio agreed at 105 on the tip and UTXO hash with one active confirmation and the expected change.
- All 927 Node tests and 41 standalone verifiers passed. The disconnect followed arrival. The adapter withheld a successful reply. Natural RPC failures, controller loss, periodic rebroadcast and cross-host failures remain unverified. Native binaries and wallet defaults were unchanged. The intermittent dev.15 payer issue remains open.
- At 12:59:33 the separate v0.8 second attempt had recorded 49,381.12 continuous seconds. Its first-to-last sample window covered 82 outages and 82 received blocks without duplicates. Neither 24 nor 72 hours has been verified.
- Next, cut the link before B accepts the return. Keep delivery unknown when B reconnects with an empty pool. Test an explicit reannouncement of identical bytes separately and require one active confirmation with unchanged fees and change.

## 2026-12-23, 12:20 Singapore time · v0.12-dev.5 verifying a return after a withheld reply

- The [recovery lab](core/P2P-BUILD.md#verify-delivery-after-a-missing-send-reply) can pause C's outbound stream on its existing link to B. The test adapter withholds a successful native retry reply. Delivery stays unknown until the miner independently sees the original signed transaction. The controller keeps A isolated if B cannot establish receipt.
- Six trials passed on three loopback processes and three isolated Linux guests sharing one physical host. Four withheld replies. While C held the stream, B had an empty pool and zero transaction bytes. Resuming that connection needed no further submission. The two controls received a normal reply. All six runs recorded one call to relay the original payment, 5,428 matching transaction message bytes and a single active confirmation. Each trio agreed on its tip and UTXO hash at 105.
- All 915 Node tests and 40 standalone verifiers passed. Timeout and absent receipt tests used in-memory inputs. The live fault used a test adapter. Natural RPC failures, periodic rebroadcast and loss of the controller itself remain unverified. The native binaries and wallet defaults were unchanged. The intermittent dev.15 payer issue remains open.
- At 12:16:33 the separate v0.8 second attempt had recorded 46,800.33 continuous seconds. Its first-to-last interval covered 77 outages and 77 received blocks without duplicates. Neither 24 nor 72 hours has been verified.
- Next, test losing the peer connection after the withheld reply. Require an unresolved result on the old link, fresh evidence on reconnect and one active payment with the expected change. Do not treat peer replacement or local RPC acceptance as delivery.

## 2026-12-23, 12:01 Singapore time · v0.12-dev.4 checking for late delivery before retry

- The [private peer lab](core/P2P-BUILD.md#check-a-return-that-arrives-just-before-the-retry-decision) checks the miner's pool and original connection again before requesting a retry. C counts calls to submit the signed transaction. A controlled release and a retry share one allowance. The miner verifies the original signed bytes and a single pool insertion before A returns.
- Six trials passed across three loopback processes and three isolated Linux guests on the same physical host. B started empty and observed no delivery over 15,003 to 15,084 ms. In four runs the lab then asked C to announce the return. B received it and suppressed the retry. Both controls still needed one retry. Each run recorded one send call and 5,428 matching transaction message bytes. Each trio agreed on its height-105 tip and UTXO hash with one active confirmation.
- All 901 Node tests and 39 offline verifiers passed. Automatic arrivals and a lost RPC reply were tested with in-memory inputs. The last check and send are separate operations. The tests leave Core's periodic timing, user wallet defaults, consensus and issuance unchanged. The intermittent dev.15 payer issue remains open.
- At 11:58:32, the separate v0.8 second attempt had recorded 45,720.30 continuous seconds. The first-to-last sample interval included 76 outages, 76 received blocks and no duplicate downloads. Neither 24 nor 72 hours has been verified.
- Next, withhold a successful send reply from the live controller. Keep the outcome uncertain until B independently proves receipt. Verify no second submission, one active payment and the expected change after mining. If B has no receipt, the controller must leave the payment unresolved.

## 2026-12-23, 11:44 Singapore time · v0.12-dev.3 returning a payment to an empty miner

- The [relay lab](core/P2P-BUILD.md#recover-a-return-when-the-miner-loses-its-pool) isolates A and restarts the wallet-free miner B without a saved pool. C recovers its original return after one or two daemon exits. B can then receive it only from C.
- Six private trials passed across loopback processes and three isolated Linux guests on one host. Four empty-miner observations lasted 15,003 to 15,044 ms. None showed automatic delivery within that window. After one explicit retry per case, C and B recorded 5,428 matching transaction message bytes. Neither retained-pool control needed a retry. The three nodes agreed on the height-105 ledger with one active confirmation. The explorer read only the new block on its last refresh.
- All 892 Node tests and 38 offline verifiers passed. Two invalid launch commands and an extra interrupted control were excluded. The same native binaries, wallet defaults, network guards, consensus and distribution rules were used. No power loss or cross-host result is claimed.
- At 11:39:34, v0.8 attempt two had recorded 44,581.60 continuous seconds. The first-to-last interval covered 74 outages and 74 received blocks with zero duplicates. Both the 24-hour and 72-hour milestones remain open.
- Next, check the race between an empty observation and a late peer delivery. Suppress a redundant retry if B already has the original transaction, reject mismatches and require single settlement. Keep any immediate retry opt-in. Core's later periodic rebroadcast and the separate dev.15 payer issue remain unverified.

## 2026-12-23, 11:23 Singapore time · v0.12-dev.2 recovering twice before reconnection

- The [private peer lab](core/P2P-BUILD.md#interrupt-the-recovered-wallet-before-reconnection) can interrupt C a second time after its locked wallet recovers a pending return. One blocking listener stays in place through both restarts. C's pool began empty each time and regained the same signed transaction before receiving any peer data.
- Six runs passed on loopback processes and on isolated three-guest networks sharing one host. B either waited for C or mined while C was down the second time. Both schedules and a single-exit control reached height 105 with the same tip and UTXO hash across each trio. C's history showed one outgoing 2.5 test QBIT payment, one 2,910 satoshi return fee and 4.49997090 in change. The return went from zero to one active confirmation.
- All 885 Node tests and 37 offline verifiers passed. Eight new tests cover command validation, interruption ordering, isolation, accounting, source versions and independent trials. The same native binaries and network guards were used. No consensus or distribution changes.
- At 11:20:33, v0.8 attempt two recorded 43,440.49 continuous seconds. The 725-sample interval included 72 outages, 72 received blocks and no duplicate downloads. Neither endurance target was reached. The stopped attempt is excluded.
- The guest OS and storage survived. The other peers kept the return until mining. Cross-host failures and the intermittent dev.15 payer issue remain open. Next, isolate A and restart B with an empty pool before C reconnects. Measure whether the recovered wallet announces the original return without manual submission and whether B can mine it once.

## 2026-12-23, 11:03 Singapore time · v0.12-dev.1 independent ML-DSA-65 verification

- The [interoperability lab](core/ML-DSA-INTEROP.md) checks 226 public verdicts with Node. OpenJDK 25 independently matched 197 fixed-size empty-context cases and verified a fresh two-input Node payment. The Core header accepted all three new witnesses and rejected both controls.
- In the three-process trial, A paid 7 test QBIT to a disposable Java key. Java signed the confirmed output. B mined the second payment at 103 after C saw it in the pool. C received 6.9999 test QBIT. In a separate same-host three-VM run using native wallets, the sender restarted during a reorganization and caught up at 105.
- All 877 Node tests and 36 offline verifiers passed. Reimporting the public data and license reproduced all six files byte for byte. No changes to consensus, wallet signing defaults, network guards, binaries or distribution.
- At 11:01:32 the independent v0.8 relay recorded 42,300.28 seconds on attempt two, with 70 outages, 70 blocks received and zero duplicates over the measured interval. Both endurance targets remain open. No cross-host or audit claims.
- Next, exercise a second interruption between wallet recovery and reconnection and require one debit, one fee and one confirmed return. Extend independent signing coverage to a separate host only when an isolated environment is available.

## 2026-12-23, 10:04 Singapore time · v0.11-dev.25 recovering an interrupted return

- The [restart exercise](core/P2P-BUILD.md#restart-the-returning-wallet-after-rollback) interrupts C's daemon after a competing branch puts its signed return back in the pool at height 104. C restarts with no saved pool. Loading its intact encrypted wallet while locked and disconnected recovers the same signed transaction and reserves its input.
- Six successful trials covered an uninterrupted control and two restart schedules on loopback and on three isolated Linux guests sharing one host. B either waited for C or mined while C was down. The three nodes agreed on the height-105 tip and UTXO hash per trial, with one confirmation for the return. A and C held 45.49997090 and 4.49997090 test QBIT respectively.
- Two earlier process runs stopped on a diagnostic assertion about peer height. The controller now specifies the expected rejoin height, and C verifies the locally observed state and peer traffic. The incomplete runs are excluded from the six passes. All 16 disconnected controls, 867 Node tests and 35 offline verifiers passed.
- The independent v0.8 run reached 38,760.31 seconds on attempt two at 10:02:32. The first-to-last sample interval recorded 64 outages, 64 received blocks and zero duplicates. The 24-hour and 72-hour targets remain open.
- The daemon exited after a chainstate check. Guest power, disk and wallet data survived. No cross-host trial, browser test or independent audit. The dev.15 payer recovery issue remains open. No changes to the native binaries, offline guard, consensus or distribution policy.
- Next, interrupt C again after it recovers the payment locally but before it reconnects. Require one reservation, one debit and one fee for the same return after the second restart. Continue observing the existing relay run.

## 2026-12-23, 09:41 Singapore time · v0.11-dev.24 return payment reorganization

- [the native spend exercise](core/P2P-BUILD.md#replace-the-block-confirming-a-return-payment) can isolate either wallet after relay. B confirms the return at 103 with the other wallet online. The isolated endpoint builds a higher-work branch with two empty blocks extending 102.
- Six trials covered both fork roles and the connected control on loopback and in three isolated guests sharing one host. At 104 the return was pending again, C's original receipt remained confirmed and the input was reserved. At 105 the same transaction confirmed once. A finished with 45.49997090 and C with 4.49997090 test QBIT. B's wallet-free index dropped the displaced block and read only the two replacement blocks at 104.
- All 16 disconnected controls, 858 Node tests and 34 offline verifiers passed. Development caught and corrected a replay assumption that treated A's unpaid request as confirmed before the return existed. The prior dev.23 observations and new control both replayed successfully.
- At 09:39:32 the independent v0.8 relay had recorded 37,380.30 continuous seconds on attempt two. The first-to-last interval showed 62 outages observed, 62 blocks received and zero duplicate downloads. Both endurance targets remain open.
- No cross-host trial, browser rendering test or independent audit. The intermittent dev.15 resume failure remains open. The native binaries, offline guard, consensus rules and distribution policy are unchanged.
- Next, interrupt the recovered sender after rollback while its return is pending. Check what survives a restart, preserve the signed transaction ID and reconcile both balances, fees and change with B after reconfirmation. Keep monitoring the existing relay.

## 2026-12-23, 09:24 Singapore time · v0.11-dev.23 spending a recovered receipt

- The [private return payment exercise](core/P2P-BUILD.md#spend-a-recovered-receipt) verifies that C can spend a receipt from a wallet restored from a prepayment backup. A paid C 7 test QBIT. C sent 2.5 back to A's new address. B relayed, mined and indexed both payments with no wallet loaded.
- In separate three-process and three-VM trials, B mined the payments at 102 and 103. C kept one confirmed receipt while its 4.49997090 change moved from pending to spendable. A finished with 45.49997090. Both fees were 2,910 satoshis. All nodes in each trial agreed on the signed transaction digests, tip and UTXO hash. B's index read zero blocks for the pool-only update at 102.
- Both two-request reorganization controls, 16 disconnected controls, 851 Node tests and 33 evidence verifiers passed. The new spend trial used the existing daemon and reservation directory throughout recovery. No graphical browser test or new native build. The guests shared one physical host. The intermittent dev.15 failure remains unexplained. Consensus, network guards and distribution policy are unchanged.
- At 09:21:33 the separate v0.8 relay had recorded 36,300.34 continuous seconds on its second attempt. The first-to-last interval recorded 60 outage observations, 60 additional blocks and no duplicate downloads. Both endurance targets remain open.
- Next, replace the block that confirms the return payment. Check the original receipt, pending return and change after rollback, then confirm the same transaction again and reconcile both wallets with B. Keep monitoring the existing relay.

## 2026-12-23, 09:03 Singapore time · v0.11-dev.22 receiving sessions across a reorganization

- [the optional viewer exercise](core/P2P-BUILD.md#check-the-receiving-page-through-a-branch-switch) compares two equal-value requests on C with one wallet-free index on B. C now sees the first confirmation before restoring a prepayment backup. It retains its separate reservation directory.
- Two receiver trials used three processes and three isolated Linux guests on one host. C checked both local HTTP sessions at six checkpoints per trial. The original payment was confirmed at 102, pending again at 103 and credited exactly once at 104. The other request remained unpaid. The new viewers rejected both old credentials. A separate process trial used the original command.
- Six payer controls, 16 disconnected controls, 845 Node tests and 32 evidence verifiers passed. Chromium replayed the two saved traces offline across 48 fresh and 40 stale views. The live network checks used the API directly. No new daemon build or changes to consensus, guards or distribution. Cross-host outages, abrupt power loss and the dev.15 failure remain open.
- At 08:59:33, the independent v0.8 relay had recorded 34,980.96 continuous seconds on attempt two. The first-to-last sample interval recorded 58 outage observations and 58 received blocks with no duplicate downloads. Neither 24 nor 72 hours has elapsed.
- Next, spend the confirmed receipt over isolated P2P. Check that the original request stays paid exactly once while the wallet and explorer reduce the spendable balance and account for the fee and change. Keep monitoring the existing relay.

## 2026-12-23, 08:42 Singapore time · v0.11-dev.21 wallet freshness after a branch switch

- The [wallet viewer](wallet/README.md#when-the-connection-drops) now hides receipt entries, expanded details and confirmation badges on failed or expired reads. Balances remain marked as historical. A stale first read cannot establish a rollback baseline.
- Six live trials passed on loopback and three isolated Linux guests sharing one host. Four full restarts checked ten authenticated wallet snapshots against the local explorer. On early return, A's change and C's independent wallet credit went from pending at 103 to spendable once at 104. The late return retained the old tip during a failed read despite equal balances. The other two trials restarted the daemon only.
- A separate disconnected Chromium run at desktop and mobile widths confirmed stale receipt removal, a rollback warning and recovery. All 835 Node tests, 31 evidence verifiers and 16 disconnected controls passed. The native binaries, guards, consensus and distribution policy remain unchanged. Cross-host failures, abrupt power loss and the earlier dev.15 interruption remain open.
- At 08:40:33 the independent v0.8 relay had recorded 33,840.41 continuous seconds on attempt two, with 56 outages, 56 receipts and no duplicate downloads. Neither 24 nor 72 hours has been reached.
- Next, check C's receiving page on the same isolated P2P chain, including a cached read during a reorganization. Require one matching transaction output, no active stale confirmation and a single spendable credit after recovery. Keep the existing relay workload running.

## 2026-12-23, 08:20 Singapore time · v0.11-dev.20 pending change after a full restart

- The [new restart timing](core/P2P-BUILD.md#reboot-while-a-payment-is-pending-on-the-replacement-branch) returns A from the original disk before B mines again. The host requires A's old ledger offline, a single pending payment and change at 103, and one active confirmation at 104. The sequence checks use one daemon and one connection.
- Three process trials and three same-host VM trials passed. A's new pool sequence advanced from 1 to 2 to 3 in both cold returns. The original 4,299,997,090 satoshis of change became pending, then spendable again. C had one 700,000,000-satoshi credit. All three final UTXO hashes matched within each run. The new connection carried zero separate transaction message bytes through the checks.
- All 825 Node tests, 30 evidence verifiers and 16 disconnected controls passed. No new daemon build, network permissions, consensus rules or distribution decisions. A's daemon was killed and the guest shut down in an orderly way. Physical outages, abrupt power loss and the unexplained dev.15 failure remain open.
- At 08:16:32 the separate v0.8 relay had recorded 32,400.24 continuous seconds on attempt two, 53 outages, 53 receipts and zero duplicate downloads. Neither the 24-hour nor the 72-hour target had been reached.
- Next, compare the wallet viewer's read-only snapshot with the explorer across the same reboot. Check that the recipient credit and payer change move through the pending and confirmed states once, and that a stale snapshot cannot show a new confirmation. Keep the relay endurance run uninterrupted.

## 2026-12-23, 07:43 Singapore time · v0.11-dev.19 same-disk payer recovery

- The [reboot exercise](core/P2P-BUILD.md#restart-the-payer-from-its-original-disk) opens the original storage in a fresh process. A must prove its old confirmation, signed debit and locked wallet at height 102 before it can reconnect. B and C settle at 104 while A is absent.
- Six native trials passed across local processes and isolated Linux guests on one physical host. Both full restarts recovered the same signed payment and change, with zero transaction message bytes on A's new connection through the check. The fresh index read 103 blocks offline and three after reconnection. The daemon-only and exit-only controls ran separately.
- All 813 Node tests, 29 evidence verifiers and 16 disconnected controls passed. The daemon received SIGKILL before an orderly guest shutdown. Hard power loss and separate physical hosts remain untested. The dev.15 failure remains unexplained. No changes to native binaries, network permissions, consensus rules or distribution.
- At 07:40:33, the independent v0.8 second attempt had recorded 30,240.89 continuous seconds, 50 outages, 50 receipts and zero duplicate downloads. The 24-hour and 72-hour checks remain open.
- Next, test a cold payer return while the competing branch still has the original payment pending. Check that only one pending debit and change output survive before the miner confirms, then reconcile all three ledgers and both wallet balances. Keep the existing endurance run uninterrupted.

## 2026-12-23, 07:05 Singapore time · v0.11-dev.18 single-stop forks and controlled exit

- The [exit control](core/P2P-BUILD.md#check-a-missing-recovery-reply) records the command marker and a missing reply under one deadline. It checks the child status and rejects extra events. The VM path additionally requires the power-down marker without an init error. The exit pair was repeated after adding these checks. Only the final pair counts.
- Six three-process and six three-guest trials passed. Both single-stop timings converged at 104 on both topologies. When A exited before replying, only B and C were credited with the final observation. C received one 700,000,000-satoshi credit. The guest trials shared one physical host.
- All 800 Node tests, 28 evidence verifiers and 16 disconnected controls passed. Deadline exhaustion was tested with a controlled clock. The dev.15 failure remains unexplained. The native binaries, private network restrictions, consensus rules and distribution policy are unchanged.
- At 06:59:33, the independent v0.8 run had recorded 27,780.37 continuous seconds on its second attempt, 46 outages, 46 receipts and zero duplicate downloads. Both endurance goals remain open.
- Next, restart the departed guest on its original disk and verify that it can catch up to B and C without recreating the wallet, duplicating the debit or reissuing the transaction. Keep monitoring the same endurance run.

## 2026-12-23, 06:39 Singapore time · v0.11-dev.17 competing branch recovery

- The [reorganization lab](core/P2P-BUILD.md#diagnose-a-restart-during-a-reorganization) now uses the shared interruption checks for both stops, traces wallet and explorer observations and separates controller deadlines, closed pipes and guest-reported failures. No changes to native binaries, consensus, network permissions or coin distribution.
- Eight native runs passed. The double-stop paths rejoined before or after mining at 104 on both three processes and three Linux VMs on one host. Two single-stop reorganization controls ran on processes only. The pre-confirmation control ran on both topologies. All 16 disconnected controls, 778 Node tests and 27 evidence verifiers passed.
- Stage failure and controller timeout tests used simulated faults. The dev.15 intermittent restart failure remains unexplained. The separate v0.8 supervisor was live at 06:36:33 with 26,400.46 seconds on its second attempt, 43 outages, 43 receipts and zero duplicate downloads. The 24-hour and 72-hour targets are still open.
- Next, exercise the two single-stop reorganization timings on three guests and validate recovery reporting against a controlled guest exit. Preserve the existing uninterrupted endurance run.

## 2026-12-23, 06:22 Singapore time · v0.11-dev.16 payer recovery diagnostics

- [the isolated payer exercise](core/P2P-BUILD.md#recover-a-payer-before-its-first-confirmation) now checks the killed test child's cookie and directory identities before removing a stale cookie. It requires an empty restart boundary and records nine ordered checks. Catchable failures report a stage and category without copying RPC arguments, responses or exception text.
- Four independent pre-confirmation trials finished at 102. Two used three local processes and two used three isolated Linux guests sharing a single host. The two delayed reconfirmation controls reached 104. The incomplete dev.15 VM run is preserved and its cause is unresolved.
- Sixteen disconnected controls, 746 Node tests and 26 evidence verifiers passed. The native binaries, consensus rules and network guards were unchanged.
- The separate v0.8 long run had 427 samples spanning 25,560.23 seconds since the second start. It recorded 2,375 follower rounds, 42 outages, 42 receipts and zero duplicate downloads. Neither continuous duration goal was met at this checkpoint. The stopped attempt is excluded.
- Next, extend phase reporting to both restarts in the competing branch exercise and distinguish a controller timeout from a guest failure. Continue monitoring the existing 72-hour run.

## 2026-12-23, 06:03 Singapore time · v0.11-dev.15 locked wallet receipt matching

- [payment status](core/PAYMENT-STATUS.md#match-a-reviewed-payment-to-the-explorer) can check a saved transaction ID, output zero, recipient and satoshi amount against a locked wallet and the native explorer index. The public fragment contains just the transaction ID and output number. No wallet RPC was added to the browser.
- In the disconnected exercise, five fresh CLI observations and a persistent HTTP explorer agreed at heights 101–105. The original payment lost its first confirmation, returned to the pool and reached depth two on the new branch. All four mismatches produced empty standard output and no observed change to the pool, tip or balances.
- All 714 Node tests and 25 evidence verifiers passed. Six private network scenarios completed on three processes and on three Linux guests sharing one host. The pre-confirmation VM scenario required a retry. The first attempt ended at payer resume after B and C agreed at 102. The cause remains unknown. The successful attempt used the same build and fresh wallets.
- The separate v0.8 run reached 24,120.59 seconds at 05:58:33. The 403 samples cover 2,245 rounds and 40 outages with zero duplicate downloads. Both target durations remain open. No independent audit or cross-host test was performed.
- Next, improve diagnostics for payer resume without logging private data. Distinguish daemon startup, connection, block download, wallet load and final accounting. Repeat the pre-confirmation VM exercise and verify that each failure can be localized without weakening any acceptance check.

## 2026-12-23, 05:43 Singapore time · v0.11-dev.14 payment outputs across restarts

- The [native explorer](native/README.md#follow-a-payment-output) now links each addressed transfer output to its own amount, confirmation and block. It shows address totals separately and warns when the local node has no peers. The read-only lookup uses one snapshot for both views.
- Acceptance kept an explorer index alive across four payer restart timings in three processes and three Linux guests on one host. In the delayed case it cleared the obsolete block, showed no receipt during the empty-pool restart and recovered the pending payment when the locked wallet loaded. Catch-up read one local block at 104. An unchanged refresh read zero. The recipient had one credit and the payer had one debit.
- Both topologies also passed two control scenarios. Separate disconnected trials covered Chromium at two widths, HTTP and 15 wallet and guard checks. All 24 evidence verifiers and 696 Node tests passed. The 15 additional tests cover output lookups, rollback, stale data and inconsistent reports.
- The second v0.8 attempt had recorded 22,980.24 seconds at 05:39:32. The 384-sample window covered 2,143 rounds and 38 outages with no duplicate downloads. Neither duration target has passed. No cross-host test or independent audit was performed.
- Next, let a locked wallet user match a reviewed outgoing payment to the local explorer output. Verify the transaction ID, output number, destination and amount across rollback, reject mismatches and keep wallet credentials out of the explorer.

## 2026-12-23, 05:23 Singapore time · v0.11-dev.13 payment confirmation during payer isolation

- Added [a fourth restart timing](core/P2P-BUILD.md#compare-payer-restart-timings). After the second crash and offline wallet load, A stayed at 103 with the original payment pending while B mined it and C recorded the credit at 104. A then caught up with no standalone transaction traffic on the new connection. The pool sequence advanced once on removal. All three ledgers matched and A recorded one debit.
- Acceptance includes 41 events in each new trial, one with three independent processes and one with three Linux guests on a single host. Five other scenarios ran in both environments. Fifteen offline checks, all 23 evidence verifiers and 681 Node tests passed. The 12 added tests cover event order, isolation, pool counters, source history, independent runs and consistent stability observations.
- The [snapshot option](lab/SOAK-ATTEMPTS.md#capture-one-consistent-observation) derives timing and resource windows from one verified journal prefix. At 05:19:33 the second attempt had recorded 21,781.21 seconds with 2,036 follower rounds and zero duplicate downloads between the first and last samples. The previous run contributes no time. Both the 24-hour and 72-hour targets remain open.
- The daemon builds and network restrictions are unchanged. No physical host failure was tested. Next, follow this delayed confirmation in the native explorer. Check that the original transaction stays pending on the isolated index and moves into block 104 after catch-up with no duplicate transaction or address credit. Compare the index with the wallet and active ledger in both environments.

## 2026-12-23, 04:28 Singapore time · v0.11-dev.12 offline wallet recovery after two payer crashes

- Added [a read-only check for the payment that spent change](core/PAYMENT-STATUS.md#verify-a-payment-that-spent-change). A disconnected trial verified the same child transaction while pending and after mining. Substituting the funding transaction ID failed with empty output in both states.
- Acceptance includes 669 passing Node tests. Three local processes and three Linux guests on one host each recorded 40 events. After losing its first confirmation at 102, A returned on the higher-work branch at 103 and crashed again. Its second restart had an empty pool and no dump. With the network disabled the locked wallet restored the original signed payment. The pool sequence advanced once, stayed fixed through rejoin and all nodes agreed after the payment settled at 104.
- The first package candidate had one transient offline restart failure. A separate delayed request exposed a stale RPC cookie race. The corrected test helper passed three delayed probes, four affected live control runs and 13 additional fixture tests. Diagnostic details distinguish the reproduced race from the original failure.
- Repeated four control exercises in both topologies. The controller and guest digests for the previous two releases remain bound to their original revisions. The two forced exits followed chainstate flushes. Host power loss and cross-host behavior remain untested.
- At 04:19:33 the existing second stability attempt had reached 18,180.38 continuous seconds. The measured interval covered 1,701 follower rounds without duplicate downloads. Both continuous endurance targets remain open.
- Next, have B mine the restored payment while A is still disconnected after the second restart. Check that A keeps its pending view until it learns the block, then retires the pool entry, records a single debit and agrees with B and C on the ledger. Require separate process and VM runs.

## 2026-12-23, 04:03 Singapore time · v0.11-dev.11 payer recovery before reconfirmation

- Added [a read-only change lookup](core/PAYMENT-STATUS.md#check-the-change-output) for the locked review wallet. A disconnected trial followed a 7 QBIT payment across rollback and replacement. Spending its change on a second payment left 4,049,994,180 satoshis after both fees.
- Acceptance includes 634 passing Node tests. Both three loopback processes and three mutually authenticated Linux guests on one host passed the new native P2P exercise. A returned at 103. Its local pool already contained the same signed payment before wallet load. The pool sequence stayed at 2. Both wallets reported pending balances. B confirmed the payment again at 104 without manual resubmission. All three nodes agreed on the tip and UTXO hash at both heights.
- Repeated the separate late return, pre-confirmation outage and backup restoration cases in both environments. The earlier v0.11-dev.10 reports retain the original controller and guest digests. Current runs check the updated sources.
- At 04:01:33 the second long run had recorded 17,100.28 continuous seconds. The measured interval covered 1,602 follower rounds with no duplicate downloads. Neither the 24-hour nor the 72-hour target has been met.
- Next, crash A again at 103 after its first recovery, while the payment is still pending. Check for an empty local pool and no dump before wallet load, then observe whether the locked wallet recovers the payment without a manual send. Require the original signed bytes, one final debit and matching ledger hashes in processes and VMs.

## 2026-12-23, 03:41 Singapore time · v0.11-dev.10 payer recovery after a reorganization

- Added [an earlier confirmation check](core/PAYMENT-STATUS.md#check-an-earlier-confirmation) using a saved block hash. The read-only command compares the signed transaction in that block with the locked wallet and current branch. It distinguishes an unchanged confirmation, a new confirmation and a disconnected payment.
- Acceptance includes 608 passing Node tests. The offline review trial checked ten historical observations, including a same-height replacement, a move from 102 to 103 and a confirmation growing to depth two. Two unrelated block lookups failed without returning payment data.
- Native P2P passed with three loopback processes and with three Linux VMs on one host. A stored its confirmation at height 102 before its daemon was killed. B switched to C's higher-work branch at 103 and mined the same payment again at 104. A downloaded the replacement chain before loading its wallet. The old block was detached and the new confirmation produced a single debit. Each run ended with matching tips and UTXO hashes.
- At 03:39:33 the existing second stability attempt reached 15,780.42 seconds. The sample window covered 1,479 follower rounds without duplicate downloads. The continuous 24-hour and 72-hour targets remain open.
- Next, bring A back at height 103 before reconfirmation. Check the original payment in the pool, pending change, receiver credit and locked wallet state on both sides of the next block. Require a single final debit, matching UTXO hashes and no manual resubmission in process and VM runs. Continue observing the same stability run.

## 2026-12-23, 03:20 Singapore time · v0.11-dev.9 offline payer recovery

- Added [a read-only comparison](core/PAYMENT-STATUS.md#compare-two-competing-payments) of direct wallet conflicts. Both records, active spend and funding views must agree under common chain and pool checks. The terminal reports one debit in either argument order. The original status and reconciliation formats remain available.
- Acceptance includes 587 passing Node tests. Two disconnected miners confirmed competing spends while the payer was down. The controller copied blocks by local RPC. A tie preserved the original debit, then a higher-work fork replaced it with the rival debit. Another forced exit preserved that result.
- Native P2P separately passed with three local processes and with three Linux VMs on one host. After relay and a forced payer daemon exit, B mined block 102, C saw the 7 QBIT credit and A downloaded the block before loading its locked wallet. All three UTXO hashes matched. Independent backup and reorganization runs passed in both topologies.
- At 03:19:33, the existing second stability run reached 14,580.32 continuous seconds. The sample window covered 1,366 follower rounds without duplicate downloads. The 24-hour and 72-hour targets remain open.
- Next, keep the payer down during a competing native P2P branch replacement. Verify its return after the reorganization in processes and VMs. Require a matching best block and UTXO hash, one active debit, the correct receiver balance and no duplicate submission. Preserve the disconnected review profile and continue observing the same long run.

## 2026-12-23, 03:01 Singapore time · v0.11-dev.8 payment reconciliation

- Added [optional input reconciliation](core/PAYMENT-STATUS.md#reconcile-after-a-restart) for the locked payer. Each input is checked against its funding block, both UTXO views and the local pool spender. The command separates pending and confirmed debits, including the fee once. Existing lookup output is unchanged without the flag.
- Acceptance includes 572 passing Node tests and four forced process exits across two offline trials. Loading the default wallet restored the same signed 70 QBIT payment. With broadcasting disabled the 2.5 QBIT payment stayed inactive until the controller reintroduced the original bytes. A separate disconnected miner confirmed it. The controller copied blocks by local RPC. Ten further paired observations covered rollback, abandonment and direct conflicts.
- Separate native P2P checks passed with three processes and three VMs on one host. At 02:59:32 the existing second stability attempt had recorded 13,380.23 seconds. The measured window contained 1,254 rounds and no duplicate downloads. Both continuous duration targets remain open.
- Next, test recovery when the payer stays offline through confirmation and later imports the winning branch without reintroducing its own transaction. Check both the original and a competing spend across restart and reorganization. Require agreement on the active tip, UTXO hash and one winning debit. Continue observing the same stability run.

## 2026-12-23, 02:40 Singapore time · v0.11-dev.7 read-only payment tracking

- Added [a terminal lookup by reviewed txid](core/PAYMENT-STATUS.md). It checks the locked payer wallet, original transaction bytes, fee, change, input commitments, active blocks and mempool. It never retries or unlocks. Missing history is inconclusive.
- Acceptance includes 563 passing Node tests. A deliberate dropped HTTP response body was followed by ten observations across rejection, submission, rollback, reconfirmation, eviction, abandonment and a competing spend. The two-input and no-change controls passed. The original CLI and offline guards passed again.
- Native P2P separately passed on three processes and three Linux VMs on one host. At 02:38:32 the existing second continuous run had recorded 12,120.28 seconds. Its sample window covered 1,135 rounds with no duplicate downloads. The 24-hour and 72-hour targets remain open.
- Next, check interrupted-payment recovery across an unclean restart with an unsaved pool. Verify that a wallet-only record stays inactive until actual re-entry, and that independent confirmation reconciles the debit once. Keep the observer read-only and monitor the existing soak.

## 2026-12-23, 02:16 Singapore time · v0.11-dev.6 viewer refactor

- Extracted the loopback listener, RPC transport, option parsing and disposable lab setup used by the native explorer and wallet. Each viewer retains its own query and permission checks, rendering and mining schedule. See the [source guide](README.md#source-guide).
- Verification records 547 passing Node tests, 20 unmodified reader tests from the parent commit, 12 live local checks and two headless Chromium runs. The 20 compatibility checks overlap with the full suite. The wallet and explorer both followed confirmation, rollback and reconfirmation.
- This maintenance snapshot keeps the existing commands, private network scope and daemon builds. No consensus or distribution changes. No new VM run or additional stability checkpoint is claimed. The next feature remains read-only payment tracking by reviewed transaction ID.

## 2026-12-23, 01:44 Singapore time · v0.11-dev.6 reviewed payments

- Built [a dedicated disconnected payment review profile](core/PAYMENT-REVIEW.md) from the pinned Bitcoin Core 32.1 sources. The terminal checks the exact input values, outputs, requested fee rate, absolute fee, transaction ID and active block hash while locked. The node compares the review again under the wallet lock before signing. The original offline and P2P binaries remain separate.
- Acceptance includes 542 passing Node tests. A same-height replacement, a competing spend with an equally valuable alternative input, a new change address and a changed rate with the same txid all invalidated old approvals. The one-input 2.5 QBIT payment and the two-input 70 QBIT payment matched their reviews when mined. Review and cancellation consumed no address.
- The prior P2P profile separately passed the three-process and same-host three-VM reorganization exercise. The ongoing second stability attempt reached 8,640.94 seconds and 15 cycles at 01:40:33. The measured window included 808 rounds and no duplicate downloads. The 24-hour and 72-hour targets remain open.
- Next, add a read-only payment status check by reviewed txid. Distinguish a lost reply after successful submission from a rejected payment. Verify pending, confirmed, disconnected, reconfirmed and conflicting outcomes without resubmitting or unlocking. Continue monitoring the same long run.

## 2026-12-23, 01:01 Singapore time · v0.11-dev.5 wallet backup freshness

- Added [optional comparison against the current locked wallet](wallet/README.md#compare-with-the-current-wallet) to rehearsal and staging. Both commands check the complete public Qbit program inventory and remaining slots before accepting the recovered copy. File-only recovery stays available. Browser permissions are unchanged.
- Acceptance includes 526 passing Node tests. With an unchanged reservation directory, both commands refused a backup predating change and a second backup predating a refill with the same reserve count. A fresh restore recovered 449,997,090 satoshis of change and issued the same next address. Three processes and three Linux VMs on one host separately verified that receiving, restoring and reorganizing a payment preserved all 16 public programs and 14 remaining slots.
- At 00:58:33 the second long run had reached 6,120.57 seconds with 11 cycles. Between the first and latest samples there were 572 rounds and no duplicate downloads. The interrupted first run remains separate. The 24-hour and 72-hour checks are pending.
- Next, help users review a payment before sending. Bind the terminal confirmation to the intended destination, amount, inputs, fee and change. Reject stale previews after a conflicting spend or a reorganization, check that cancellation consumes no address and keep all signing in the terminal workflow. Continue observing the existing long run.

## 2026-12-23, 00:45 Singapore time · v0.11-dev.4 wallet recovery rehearsal

- Added [complete backup sets, independent fingerprint checks and locked restore rehearsals](wallet/README.md#back-up-and-recover-requests). A separate command repeats the checks before staging files in an empty private directory. The original node and the source set stay untouched by rehearsal.
- Acceptance includes 508 passing Node tests, a client killed after reservation, recovery without another key, cancellation before staging and a confirmed spend from a restored 7 QBIT receipt. A misassigned request failed the actual Core restore check. Three local processes and three isolated Linux VMs on one host separately recovered both wallet and reservation files through a chain reorganization at heights 102–104.
- At 00:43:32 the second stability attempt had run for 5,220.25 seconds with nine cycles and zero duplicate downloads in the measured window. The interrupted first attempt remains separate. Neither long-duration gate has passed.
- Next, detect wallet changes that leave the reservation directory unchanged. Check an older set after change-only activity and a new key batch, then verify that an updated set restores the correct next unused slot. Continue monitoring the same long run.

## 2026-12-23, 00:26 Singapore time · v0.11-dev.3 saved receiving requests

- Added [saved requests](wallet/README.md#save-a-receiving-request) with exact amounts, a local reservation book and a fresh encrypted wallet backup before the terminal displays the new destination. The locked viewer pins the saved amount. The terminal checks for stale wallet cursors before issuing new addresses, previewing or sending with change.
- Acceptance includes 481 passing Node tests, forced daemon termination, a clean-directory restore, and separate three-process and three-VM native relay trials. Of two equal requests, only the intended destination followed the payment through backup restore, rollback and reconfirmation. All VMs shared one physical host. The supplied client requires an intact local book and one writer. Direct Core calls do not enforce local reservations.
- The second v0.8 attempt was live with 4,080.25 seconds and seven cycles at 00:24:32. No duplicate downloads were observed. The earlier interrupted attempt remains separate. The 24-hour and 72-hour gates are open.
- Next, verify a complete wallet and reservation backup set before use. Cover interruption between reservation and wallet backup, mismatched copies and a read-only recovery rehearsal. Continue observing the existing stability process.

## 2026-12-22, 23:44 Singapore time · v0.11-dev.2 receiving requests

- Added [read-only monitoring for a single issued address and exact amount](wallet/README.md#track-one-receiving-address). The reader checks ownership, active outputs and the balance inventory on every refresh. An unavailable wallet clears the address. A one-satoshi discrepancy or multiple receipts require review. The browser has no signing endpoint.
- Acceptance records include 453 passing Node tests, independent three-process and three-VM P2P trials on one host and a disconnected spend from a restored backup. C tracked the same output through a restore from before payment, a winning competing branch and reconfirmation. B checked the ledger independently. Separate browser and HTTP checks covered copying, stale data and rollback.
- At 23:42:32 the second v0.8 stability attempt had recorded 1,560.28 continuous seconds across 27 samples and three cycles. The earlier 6,840.25 seconds remain separate. Both real-time milestones are open. No extra supervisor was launched.
- Next, prevent reassignment of used receiving addresses across sessions and test restart and backup recovery of request records. Continue tracking the uninterrupted stability attempt. No cross-host test or public deployment.

## 2026-12-22, 23:27 Singapore time · v0.11-dev.1 private wallet viewer

- Added a [local read-only wallet interface](wallet/README.md) with lock state, separate balance categories, incoming outputs, privacy controls and a rollback warning. A new random link grants access for one server session. The viewer cannot unlock, sign or transmit payments. No daemon or consensus defaults changed.
- Two independent acceptance trials used three processes and three isolated Linux guests on a single host. C's locked wallet agreed with B's wallet-free explorer at 101, 102, after restarting C's daemon and reloading the wallet at 102, at rollback to pending at 103 and at reconfirmation at 104. One receipt and one 7 test QBIT credit remained.
- HTTP, session restart and Chromium checks used separate disconnected wallets. 426 Node checks passed, up from 400.
- The first v0.8 supervisor stopped after the last record at 22:39:46. Its 6,840.25 seconds, 12 recoveries and resource records are preserved. The exit cause is unknown. A fresh run uses `soak-72h-r2.json` in the original scratch directory. Use `python3 -B lab/soak-attempts.py "$SOAK_DIR/soak-72h.json"` to inspect both attempts. At 23:26:33 the new run alone reached 600.71 seconds and one recovery. Neither milestone has passed. Do not duplicate an active run.
- Next, add a receive workflow for a pre-issued native wallet address and verify ownership and payment matching after restore. Keep signing and new key operations outside the browser. Monitor the independent 24-hour checkpoint and 72-hour run. Cross-host isolation and longer passive propagation remain open. Distribution remains undecided.

## 2026-12-22, 22:27 Singapore time · v0.10-dev.1 native explorer

- Added a [read-only browser](native/README.md) for existing private Core nodes and a separate timer-driven offline demo. No daemon or wallet defaults changed. The index retains the common chain prefix and replaces detached history. A failed refresh labels the previous complete view stale.
- Three processes and three Linux guests on one host followed a signed payment through confirmation at 102, rollback to pending at 103 and reconfirmation at 104. The two initial attempts failed at shutdown and were excluded. Both fresh trials passed after stopping the leaves before the hub.
- The disconnected HTTP exercise and Chromium interaction check verified temporary loss of the reader and a single final 7 test QBIT credit. 400 Node tests passed, up from 369.
- At 22:25:46 the original v0.8 continuous run reached 6,000.25 seconds and ten recoveries. Both 24 and 72 hours remain pending. Longer passive propagation and cross-host fault isolation are still open.
- Next, add a local native wallet view for locked status, receipts and pending changes. Compare it to the wallet before and after a restart and a competing branch. Keep signing and RPC credentials out of the browser. Continue monitoring the original run. Distribution remains undecided.

## 2026-12-22, 22:05 Singapore time · v0.9-dev.5 reconnection timing

- Added a [read-only watch](core/WATCH-PAIR.md) and a bounded automatic retry in the disposable lab controller. Both original signed transactions must be visible on B before it can mine. A complete pair skips the retry. A changed tip, changed peer, inconclusive watch or failed RPC aborts the trial.
- Two three-process and two three-VM trials used separate immediate and delayed policies. None of the four 15-second Qbit watches observed an automatic return. Across both policies all eight recoveries used one requested relay from C or A. Each recovery carried 10,813 transaction bytes. Each run ended with one 7 test QBIT credit at height 102, a verified chain and matching UTXO hashes on all nodes. The three guests shared one host.
- The ordinary Taproot control also saw two empty 15-second windows and recovered after explicit relay. The same patched daemon ran all three processes. This does not establish upstream parity or exclude a later native rebroadcast. Neither daemon nor wallet defaults changed.
- Repeated a separate process and VM fork from confirmation at 102 through rollback at 103 and reconfirmation at 104. Loopback restrictions, encrypted wallet restoration and offline process interruptions passed. 369 Node tests passed, up from 291.
- The new [continuity reader](lab/SOAK-CONTINUITY.md) matched the live v0.8 supervisor. At 22:03:46 Singapore time, 79 samples covered 4,680.28 seconds since start, eight recoveries and height 110. Resource deltas showed no repeated block between samples. Both 24-hour and 72-hour milestones remain open.
- Next, keep watching the existing v0.8 run and connect a read-only native explorer to the isolated node. Verify block lookup and payment state across 102 → 103 → 104, including removal of stale confirmations and a single final balance. Longer passive propagation and cross-host fault testing remain open. No public deployment or distribution decision.

## 2026-12-22, 21:47 Singapore time · v0.9-dev.4 miner pool loss

- Added [read-only pair status](core/PAIR-STATUS.md) for the local pool and a known active block. Twelve live checks distinguished partial, pending and confirmed payments, refused stale blocks and showed why absence from the pool alone is inconclusive.
- In two three-process and two three-VM exercises, the wallet-free miner lost its unsaved pool twice per run. After an empty offline check each time, B received the original pair from C alone and then A alone. Each recovery carried 10,813 bytes of transaction messages. Explicit relay was requested. Propagation may already have started at reconnection.
- B mined both transactions at height 102. Three tips and serialized UTXO hashes agreed. C received 7 test QBIT once. B verified the confirmed pair after a clean offline restart. The forced stops targeted only the daemon after flushing chainstate. All guests were on one host. A preliminary RPC startup failure prompted stale credential cleanup in the disposable miner harness. Its precise cause remains unconfirmed.
- 291 Node tests passed, up from 223. Repeated the loopback restrictions, six disconnected wallet recovery interruptions and the same-binary package policy comparison. No daemon changes, distribution decision or public deployment.
- Added a [read-only sampling window](lab/SOAK-WINDOW.md). At 21:45:46 Singapore time the separate v0.8 relay had run 3,600.31 seconds with 61 samples, six recoveries, height 108 and a maximum gap of 81.29 seconds. No duplicate blocks appeared between the first and last samples. The existing 24-hour and 72-hour checks remain open.
- Next, measure reconnection without explicit relay against a separate run with explicit relay. Record a bounded wait for each peer, the arrival of each transaction and whether a fallback was needed. Confirm one receipt and matching tips and UTXO hashes. Continue observing the original v0.8 run independently.

## 2026-12-22, 21:27 Singapore time · v0.9-dev.3 dependent payment recovery

- Implemented [parent-first relay](core/RELAY-PAIR.md) on a connected private node and [child recovery](core/RECOVER-PAIR.md) from intact locked wallets in the offline lab. Both commands preview first and accept transaction IDs instead of raw transactions. Only one parent and one child are supported.
- Two local and two isolated three-VM runs recovered both pending transactions on B before reconnecting. C observed one 7 test QBIT credit at height 102, pending funds after the switch to 103, and a single confirmed credit at 104 and after restarting offline. All VMs used one physical host. Both native hops carried 10,813 bytes of transaction messages per run.
- The API and CLI exercises covered six process interruptions with no saved pool. Sender-first wallet loading recovered both transactions. Receiver-first loading initially restored only the parent after loading both wallets. Explicit child recovery restored the pair, and a second request was skipped. The tests retained wallet files and flushed chainstate.
- The same-binary policy comparison matched Core's Taproot path on package order and rollback. The pair cost 530 versus 5,734 test satoshis at 2 sat/vB. 223 Node tests passed, up from 172, with separate native checks. No new executable or public deployment.
- The v0.8 confirmed-block relay continued from its original start. At 2026-12-22T13:27:04 UTC it had 42 samples, 2479.1 seconds, 5 completed recoveries, height 107 and a maximum sample gap of 81.29 seconds. Real 24-hour and 72-hour observations remain pending.
- Next, interrupt the P2P miner before it saves the pool. Check recovery from an independent peer with no wallet or saved pool on the miner, exact signed transaction order, one final receipt and matching UTXO hashes after restart. Continue the existing v0.8 observation. Independent upstream validation and physical-host fault testing remain open.

## 2026-12-22, 21:07 Singapore time · v0.9-dev.2 wallet and network recovery

- Added [opt-in relay of an existing signed payment](core/REANNOUNCE.md). It requires the original wallet send and identical bytes in the local pool. It never requests a wallet unlock. Check independent peer receipt and block inclusion separately.
- Two loopback and two isolated three-guest runs confirmed a 7 test QBIT payment on A/B at 102, returned it to their pools on adopting C's branch at 103, and confirmed it again at 104. C missed the initial confirmation and received the payment once. Two separate loopback runs covered a conflicting spend and receiver restart. All guests shared a physical host.
- The wallet comparison used two isolated ledgers on the same patched binary. Taproot and ML-DSA-65 matched on receiver state through local invalidation and reconsideration. Fees differed at the same requested rate. 172 Node tests passed, up from 148. The native and virtual machine exercises ran separately.
- The v0.8 relay observation recorded 22 samples over 1275.11 seconds, 3 recoveries and height 105. The existing 72-hour supervisor is unchanged. The reporter now verifies sample continuity, resource counters, the day snapshot when available, recovery pairs, and final guest audits. Neither 24 nor 72 hours has passed. These observations cover the confirmed-block relay only.
- Next, verify dependent pending transactions and restart recovery across a private peer outage. Continue observing the existing relay experiment. Physical fault isolation, independent review and full Bitcoin compatibility remain open. No distribution decision or public deployment.

## 2026-12-22, 20:48 Singapore time · v0.9 native P2P checkpoint

- The [dedicated wire build](core/P2P-BUILD.md) preserves the original offline binaries. Core binds only to 127.0.0.1, with fixed destinations and no DNS discovery. VM sessions cross mutually authenticated private TLS links.
- Two three-process and two three-VM exercises propagated the same payment within each run to all three mempools. A paid C 7 test QBIT. B confirmed it at 102. C later dropped an orphaned reward and rejoined at 105. The process runs also restarted C and caught up to 106. Negative identity, startup and socket checks passed.
- 148 Node tests passed. The independent 72-hour relay test is pending and its measurements do not cover this native wire build.
- Next, test unconfirmed transaction recovery across a partition, conflict handling and reorganization before mining. Compare outcomes with the pinned Core version, including cases where a transaction requires rebroadcast. Keep distribution undecided. No public network or independent audit.

## 2026-12-22, 20:45 Singapore time · v0.8 recovery checkpoint

- [Recovery relay and monitoring](core/STABILITY.md) build on the first private relay. C downloaded 101 new blocks once, with 64,206 response body bytes versus 127,840 in the previous two-source exercise. All three guests reached 105 after three additional outages. The active ledger and UTXO digests agreed.
- Unsaved payment recovery distinguishes the wallet's own stored transaction from an externally signed transaction that needed resubmission. Chainstate was flushed before process termination.
- 145 Node checks passed. The three-VM short test and isolated process check ran separately. A separate 72-hour run was launched from frozen inputs, with a 24-hour observation planned. Neither duration is counted as complete. Check the current journal for interruptions and review memory, disk and network trends before sign-off.

## 2026-12-22, 20:05 Singapore time · Native private block relay

Starting from the native wallet, the [private relay](core/NETWORK.md) connects one to four pinned peers per node. It supports existing paired and mesh credentials. Each node validates bounded pages of confirmed blocks through the local Qbit Core 32.1 daemon. P2P stays disabled. No native consensus rules, earlier ledger files or distribution settings changed.

- Two three-VM exercises completed on one physical host. Both rejected incorrect client and server certificates and accepted the correct paired profile. C shut down at 1. A confirmed a 7 test QBIT payment to B while C was offline. B synchronized to 102. C restored its old tip before reconnecting, then accepted 101 blocks and identified 101 duplicates. The three tips, chainwork and full UTXO hashes agreed. Each VM shut down.
- Two native processes exchanged competing branches, retained the local tip at equal work, switched at height 141 and reached 150. The relay resumed a stored branch after a restart. A separate forced-stop exercise recovered a pending payment at 101 and kept it out of the pool after confirmation at 102. Both checkpoints were flushed.
- 136 Node tests passed, up from 120. Native rule, retarget, encrypted wallet, CLI and storage checks passed separately. The legacy three-VM exercise also passed with its own JavaScript data format and height 3.
- Next, measure sustained traffic and memory during repeated disconnects, reduce duplicate suffix transfers and test recovery with unsaved pending transactions. Keep wallet recovery distinct from mempool persistence. Physical-host faults, full Bitcoin compatibility and independent review remain open.

## 2026-12-22, 16:55 Singapore time · Native ML-DSA-65 wallet

The [native wallet](core/WALLET.md) runs inside the patched Bitcoin Core 32.1 node. Its three wallet RPCs issue private regression addresses, track confirmed and pending outputs, and sign payments with fresh change. A [terminal client](core/wallet-cli.mjs) uses the local node's cookie. This work changes no block, subsidy, distribution or launch rules.

- Payment and recovery exercised two encrypted blank wallets. Two mature rewards funded a 60.12345678 test QBIT payment at height 103. The signed transaction measured 2,813 vB and paid 5,626 satoshis. After restart, a backup made before receipt found the payment. The restored wallet spent 10.00000001 test QBIT at height 104, paying 2,910 satoshis. Balance, UTXO and block checks agreed.
- Terminal workflow covered fee preview, explicit submission, watch-only export, passphrase rotation, automatic relocking, recovery of change generated after an earlier backup and a one-output spend of that change. The client accepted only the disconnected private lab.
- Storage checks exercised refill after the first 16 keys, refusal to load a copy with missing key data and refusal to unlock a copy with a damaged encrypted reserve key. An intact backup could issue a new address. Backups do not include unrelated keys generated in later batches. Make a fresh backup after receiving addresses or change are created.
- 120 JavaScript tests passed. The native checks run separately. The original explorer remains a JavaScript simulation.
- These are private tests using disposable funds. Ordinary Bitcoin signing paths remain separate. The Qbit RPCs support single-recipient key-path payments. Full wallet compatibility, graphical integration, native multi-node recovery and independent security review remain open. Coin distribution remains undecided.

## 2026-12-22, 16:40 Singapore time · Qbit Core engineering preview

**First develop the protocol. Distribution is undecided.** Earlier allocation proposals remain discussion drafts. No BTC snapshot, entitlement, extra allocation, merged mining or launch configuration has been implemented.

- The [native lab](core/README.md) applies a pinned patch to Bitcoin Core 32.1. The reference profile uses the mainnet genesis and PoW limit in a private regtest process. Its live check stopped at height zero. The independent easy profile mined 2,016 blocks on demand under controlled timestamps. Both profiles refused nine unsafe launch options and kept P2P disabled.
- Compiled Core checks compared the subsidy against the mainnet function and the expected integer schedule at all 14,000,000 heights from zero through 13,999,999. The checks cover the 210,000-block halving, target spacing of 600 seconds, 2,016-block interval and adjustment limits. This comparison does not require mining those heights.
- Native node checks rejected a premature reward spend at 99 confirmations and accepted it at 100. A payment confirmed at 101 with a 10,000-satoshi test fee. Both mempool and candidate block checks rejected ten invalid variants. At 102 two keys spent the payment and change in a single transaction with relative and absolute lock times. A restart at 150 preserved the tip and UTXOs. Manual disconnections of 2 and 50 blocks followed by reactivation restored the same tips. At 2,016 the easy profile moved from compact target `207fffff` to `201fffff`. Level 4 chain verification passed.
- 120 JavaScript tests passed, including the earlier demo suite. These are separate from the compiled and RPC checks. The historical v0.7 explorer still reads its own ledger format.
- ML-DSA-65 is enforced on the experimental witness-v2 key path only. The external signer is separate from the native Core wallet. Legacy signatures remain available. This preview has no live public chain or native multi-peer verification, no upstream-wide compatibility result and no independent security audit. Next steps include wallet integration and independent private peer recovery tests.

## 2026-12-22, 16:00 Singapore time · Qbit Explorer v0.7

Run `npm run explorer` and open [the standalone explorer](http://127.0.0.1:3718/). The [quick start](README.md#quick-start--qbit-explorer) covers the demo, the read-only file viewer and restart options. The consensus code, ledger format and older three-node lab are unchanged.

- The demo runs Qbit proof of work about every 10 seconds, with automatic signed test payments, a pause switch and a manual mining button. The hosted preview suspends mining after a minute without a viewer and resumes on the next visit. Local demos keep running until paused, stopped or capped.
- The visible page polls every 1.5 seconds. Height, full block hash, transaction ID and checksummed address lookups share one index. Appending blocks updates it incrementally. A verified replacement fork rebuilds it to drop orphaned results. Confirmed balances include rewards and exclude spent outputs. Transfer amounts exclude change.
- 109 tests passed on Node.js 24.22.3. All 91 earlier tests and 18 new explorer tests passed with no failures or skips. The new tests include timer control, query accuracy, file updates, checkpoint recovery, fork replacement and invalid inputs.
- Chromium checks covered 320, 375, 390, 768, 1024 and 1440 pixel widths. A separate preview check observed an automatic height increase from 10 to 11. The first three blocks plus genesis matched the initial ledger, the saved checkpoint matched the export and the address balance matched independent ledger replay.
- These checks used valueless test coins. They did not repeat the v0.6 VM drills or test abrupt power loss. The next reliability task is recovery of the node ledger and mempool after an interrupted write.

## 2026-12-22, 15:00 Singapore time · English edition

Qbit v0.6 now uses English throughout the web demo, offline wallet, node commands, validation messages, test assertions, setup guides and acceptance report. The network identifier, transaction encoding, block format and consensus rules are unchanged. The [original example ledger](example.json) still verifies at height 2 with a supply of 100 Q.

- All [91 regression tests](evidence/v0.6/regression.txt) passed on Node.js 24.22.3 with no failures or skips. Chromium checks covered five viewport widths, transaction relay from multiple peers, disconnects, reconnection, a fork and requeuing a payment.
- We reran the [three-node recovery drill](evidence/v0.6/mesh.json) and the two-node [relay](evidence/v0.6/relay.json), [partition](evidence/v0.6/basic.json) and [difficulty adjustment](evidence/v0.6/retarget.json) drills with the English sources. All four passed. The three VMs agreed at height 3 with cumulative work of 12,288, balances of 43, 57 and 50 Q, and empty mempools. They shared one physical host. The drill used a clean shutdown.
- `node lab/verify-evidence.mjs` checked the digests of 16 source files, the four sets of recorded events and the regression totals. The original v0.6 [evidence before translation](https://github.com/blockchainjd/Qbit/tree/fce3866f177abcda154fdc810f98bf7a0bd65df7/evidence/v0.6) remains available.

## 2026-12-22, 14:00 Singapore time

**Qbit v0.6 demonstrated three-node private networking, payment confirmation while one node was offline and catch-up on its return.** The baseline was `f6c27e7`. Local commit `a3f70e0` contains the code and original acceptance records. See the [acceptance report](plan.html).

### Changes and verification

- `node lab/create-mesh.mjs` generates configurations for two to five nodes. Each node checks every peer's private address and certificate independently. A node can request a ledger from up to four registered sources in parallel. If multiple candidates beat the local branch but tie with one another, the configured source order breaks the tie. The original two-node configuration and loopback mode still work.
- In the first three-VM run, a powered-off peer took the full 30 seconds to time out. We added a five-second TCP connection limit while keeping the 30-second total request budget. In the rerun, both A and B recorded connection timeouts for C and continued using validated sources.
- The [three-VM run](evidence/v0.6/mesh.json) used separate kernels, network interfaces and ext4 disks. Only A started with a ledger at height 2 and a signed transaction file. B and C synced to height 2 on first connection. After C shut down cleanly, B received a 7 Q payment from A and confirmed it in block 3. A received one block. C rebooted, read its disk offline, then reconnected and fetched the same block from A and B. It appended the block only once.
- All six directional cross-checks passed. The original run ended with tip hash `00009c610d56a05422e447689f10849762f29cbcd0974367c6b2429f0fc18685` on all three VMs, cumulative work of 12,288, balances of 43, 57 and 50 Q and no pending transactions. Three additional runs passed with the legacy two-node configuration, covering [equal-difficulty forks](evidence/v0.6/basic.json), [forks with different difficulties](evidence/v0.6/retarget.json) and [transaction relay](evidence/v0.6/relay.json).
- The web demo gained independent connection states for A, B and C, with manual disconnect and reconnect controls. Chromium checks covered receiving transactions from multiple sources, switching branches and mining offline. Layout checks covered 320, 390, 820, 1,024 and 1,320 pixels. The browser simulates nodes in one process. The VMs tested communication across independent guest systems.
- One legacy test in the first regression run still assumed A was B's only source. We updated the test to verify that B can pull an empty queue from C on the same chain and that B cannot accept transactions from A when the tips differ. After rerunning eight web tests, we ran `node --test --test-isolation=none --test-reporter=spec` on Node.js 24.22.3. [All 91 tests passed](evidence/v0.6/regression.txt), with no failures or skips and 14 more tests than v0.5. Run `node lab/verify-evidence.mjs` in the corresponding source tree to check 16 files and the four lab runs.

### Delivery and next steps

The original delivery included `Qbit-devnet-0.6.zip`, `Qbit-0.6.bundle`, `Qbit-acceptance-0.6.pdf` and desktop and mobile screenshots. The test network and temporary VMs shut down after the runs. At that point, the source was still local and no public network had been deployed. The three VMs shared one physical host. Tests did not cover cross-host disaster recovery or sudden power loss. ML-DSA-65 protects transaction signatures only. Peer authentication uses conventional P-256 certificates. No independent security audit took place.

The next priority was ledger and mempool recovery after an abnormal exit. Interrupt writes and verify that a restart retains the last valid ledger, rechecks pending payments and prevents duplicate confirmations. Follow with sustained sync and resource usage tests. Use only temporary test coins in isolation.

---

## 2026-12-22, afternoon in Singapore

**Qbit v0.5 completed the private sync and transaction relay upgrade.** The v0.4 baseline was `23e847b`. Commit `4517d02` contains the code and test records for this round. The [acceptance report](plan.html) tracked upgrade checks separately from the ten original v0.4 functional checks recorded below.

### Changes

- `--delta` transfers blocks after a common ancestor. When tips match it fetches no blocks. On change, the node reconstructs and fully revalidates the chain locally. A 404 from an older peer triggers a full-chain fallback. The v0.4 ledger format and 16 MiB limit remain in place.
- `--pull` accepts up to four distinct ports. Separate local nodes verified the loss of one source, a follower receiving a pending transaction without a tip change and the later receipt of one confirming block. At this stage, multiple sources covered loopback ports or different ports on one paired host. Three independent VMs had yet to be tested.
- Both peers explicitly enable `--pool --relay`. The node requests signed transactions only from validated sources with matching tips. Duplicates, conflicts and invalid transactions cannot replace local transactions. After changing branches, the node rechecks its local queue and tries to restore valid payments from the old branch.
- The single-process demo gained **Receive from A** and **Receive from B**. Layout checks covered widths of 320, 390, 820, 1,024 and 1,320 pixels. Chromium tests exercised signing, relay, mining, fork recovery and reconfirmation.

### Recorded results

On Node.js 24.22.3, `node --test --test-isolation=none --test-reporter=spec` produced [77 passes](evidence/v0.5/regression.txt), with no failures, cancellations or skips. That was 25 more tests than v0.4. All three runs used two independent Debian Linux VMs on one physical host. They communicated over mutual TLS using isolated network interfaces and separate ext4 disks. The VMs shut down after testing.

| Scenario | Observed result |
| --- | --- |
| [Relay and offline reboot](evidence/v0.5/relay.json) | B started without a transaction file. It received a 7 Q payment over the private network, recovered the payment after an offline reboot and confirmed it. A received one new block. Both nodes showed balances of 43, 57 and 50 Q and empty mempools. |
| [Equal-difficulty fork](evidence/v0.5/basic.json) | After rebooting and reconnecting, B received two blocks. Both nodes reached height 4. The conflicting payment stayed out of the mempool. |
| [Retarget fork](evidence/v0.5/retarget.json) | Controlled timestamp intervals triggered a difficulty adjustment. B switched from height 12 with 45,056 units of work to height 11 with 49,152. The sparse block locator matched only genesis, so the peer retransmitted all 11 subsequent blocks. |

In the v0.5 source release, `node lab/verify-evidence.mjs` checks nine file digests, key events from three scenarios and the test record offline. See the [two-VM lab guide](lab/README-base.md) for reproduction commands. The delivery included `Qbit-devnet-0.5.zip`, `Qbit-0.5.bundle`, `Qbit-acceptance-0.5.pdf` and `Qbit-0.5.png`.

### Private network work planned at the time

Extend the single-peer configuration to support multiple preconfigured private peers, each with its own address and certificate checks. Test three independent VMs with one peer offline. Verify that the remaining nodes keep syncing and that the returning peer catches up. Continue assessing power-loss recovery for the ledger and mempool, sync traffic and long-running stability.

The network used only valueless test coins. ML-DSA-65 protected transaction signatures and TLS authentication used P-256. This release had no independent audit, no recovery test across physical hosts, no GitHub upload and no public deployment.

---

## 2026-12-22, early morning in Singapore

**Qbit v0.4 passed all 10 functional checks on the private two-node testnet, taking progress from 70% to 100%.** The [acceptance checklist](plan.html) weighted each item equally. The implementation commit was `94d9404`.

### 08 Mempool

Both the web demo and standalone nodes supported queuing, mining and conflict removal. The ledger and mempool shared signature, ownership and amount checks. Standalone nodes used `--pool` to enable a disk cache. Tests covered double spends, restarts, revalidation after a fork and capacity limits. Two blocks confirmed 150 signed transactions. Pending payments stayed local in this release.

### 09 Dynamic difficulty and cumulative work

The web demo and standalone nodes revalidated each candidate chain before switching and switched only for strictly greater cumulative work. The [five-stage simulation](evidence/simulation.json) used a fixed seed and sampled 3,000 block intervals. At four times the initial hash rate, the average interval was 10.78 seconds with dynamic difficulty and 2.77 seconds with fixed difficulty. At one quarter of the initial hash rate, the corresponding averages were 15.44 and 38.18 seconds. The target was 10 seconds. Short windows and the 9–16 bit difficulty range led to deviations, especially at extreme hash rates.

### 10 Isolated private network and failure recovery

Two Debian Linux VMs shared a physical host. Each had its own kernel instance, network interface and ext4 disk. B booted from a blank disk and synced over TLS 1.3 with mutual certificate verification. With B's network interface disabled, the pull returned `ENETUNREACH`. The nodes queued different transactions spending the same output, restarted and mined competing branches. B shut down, rebooted, restored its branch from disk and then reconnected. Both runs checked kernel boot IDs, balances, cumulative work and tip hashes.

| Record | Result after reconnection |
| --- | --- |
| [Equal-difficulty fork](evidence/basic.json) | Height 4, cumulative work 16,384 and balances of 43, 157 and 0 Q. |
| [Different-difficulty fork](evidence/retarget.json) | B switched from height 12 and 45,056 units of work to height 11 and 49,152. The balances were 43, 507 and 0 Q. |

The second scenario computed real proof of work inside the VMs and used artificial timestamp intervals of 5 and 20 seconds to trigger retargeting. Both nodes reported tip hash `000636daaf9081c7cb80b8734d95ff381d05f204beff60edc5e64610748bb608`. We checked each of the eight source file digests in both records. The [reproduction guide](lab/README-base.md) lists the required VM tools.

### Verification and delivery

- On Node.js 24.22.3, `node --test --test-isolation=none --test-reporter=spec` produced [52 passes](evidence/regression.txt), with no failures or skips. Chromium tests also covered payments, sync, full-chain verification, queuing, rejection of overspending and mining at five viewport widths from 320 to 1,320 pixels.
- The workspace delivery included `Qbit-devnet-0.4.zip`, `Qbit-0.4.bundle` and `Qbit-acceptance-0.4.pdf`. This release was committed only to local Git. The source package excluded wallet private keys, temporary certificates, VM images and dependencies.
- Version 0.4 retained the old block format at heights 0–4. Older fixed-difficulty ledgers at height 5 and above require their matching verifier and cannot be imported directly.
- The VMs shut down at the end of testing. Host hardware failure was outside the test scope. Transactions used ML-DSA-65 signatures and TLS authentication used conventional P-256 certificates. No independent audit took place. These results cannot establish post-quantum security for the whole chain. All coins had zero monetary value. This completed the private testnet phase without a public deployment or mainnet launch.

---

## 2026-12-21, evening in Singapore

**Progress rose from 6/10 to 7/10 (70%).** The team checked each of the ten items in `plan.html`. The private testnet was still in progress.

- The baseline was v0.2 at `4c6dd8c`, with 24 passing tests. Earlier that evening, checks 05 (ledger persistence and restart recovery) and 06 (sync between independent processes on one host) had passed.
- Version v0.3.0-dev.1 at `a0bdc8c` passed check 07. It implemented encrypted test wallet backup and recovery, offline signing and node import of a signed file. The scheduler's immediate-run endpoint returned 404, so the work continued directly in the original workspace.
- Using a random test passphrase, the test deleted the original test wallet, restored the same address from a backup copy and signed in a separate process. After the temporary wallet was destroyed, the node confirmed the payment using only the public ledger and signed transaction. The payer, recipient and miner held 47.5, 2.5 and 50 Q respectively. The test block hash was `00093e0cd09fc602169d38c4ab29476ba0394155ed69a08575e80bdb9d83f582`.
- `node --test --test-isolation=none --test-reporter=spec` recorded 32 passes, no failures and no skips. Coverage included incorrect passphrases, backup tampering, overwrite protection, invalid signatures, replay rejection, corrupt ledgers and sync recovery.
- The workspace root contained `Qbit-devnet-0.3-dev.1.zip`, `Qbit-0.3-dev.1.bundle` and `Qbit-plan-07.pdf`. No private keys or user credentials were packaged. There was no GitHub upload at that stage.
- The tests used separate processes on one host. They did not establish cross-host operation, constitute a security audit or validate a production wallet. No public node was started.
- The next milestone was 08, the mempool. Reuse the ledger's validation rules for candidate payments and test conflict rejection, removal of confirmed payments, revalidation after a fork and capacity limits. Follow with 09, difficulty adjustment and chain selection by cumulative work, then 10, isolated multi-host integration and recovery. Check 10 required an actual multi-machine environment.
