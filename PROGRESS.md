# Qbit private testnet development log

The entries below describe the results and scope of each run at the time. Local development commit IDs refer to the original Git history. The first public v0.6 source snapshot was published later as [fce3866](https://github.com/blockchainjd/Qbit/commit/fce3866f177abcda154fdc810f98bf7a0bd65df7). Each lab run generates fresh test wallets, signatures and tip hashes. Historical hashes here identify the original runs. The linked evidence files for a release may reflect a later rerun.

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
