# Qbit Core engineering preview

Test a post-quantum spend using Bitcoin Core 32.1's transaction, UTXO, script, mempool and block machinery on a private regression chain. The development target is [Bitcoin's current rules outside the signature change](BITCOIN-PARITY.md). **Distribution remains undecided.** No launch, allocation, claim, BTC snapshot, merged mining or conversion of old test balances is configured.

**Only use disposable test data.** Never send BTC to a Qbit script, import an existing wallet, point the node at a Bitcoin directory or expose RPC to a network. Bitcoin nodes do not enforce this experimental witness meaning. The test harness creates isolated temporary directories, uses loopback RPC and deletes the test data on exit. Disposable encrypted wallets exist only in temporary test storage during automated wallet runs.

## Choose the experiment

- [Reviewed terminal payments](PAYMENT-REVIEW.md) use a dedicated disconnected build. Review while locked and confirm the same transaction after checking every field.
- [Native wallet viewer](../wallet/README.md) shows available funds, recent payments and the status of an optional [receiving request](../wallet/README.md#save-a-receiving-request). [Back up and rehearse recovery](../wallet/README.md#back-up-and-recover-requests) with the terminal client. See the wallet comparison and reorganization checks.
- [Native block explorer](../native/README.md) follows a private regtest node. Start an auto-mining disposable demo or monitor an existing local daemon in read-only mode. See the payment and reorganization checks.
- [v0.9 network](P2P-BUILD.md) uses a separate `qbitd-p2p` build with loopback-only native P2P. The VM test carries the native protocol across pinned TLS links.
- [Watch a pair](WATCH-PAIR.md) on a private miner. The reconnection trials compare one immediate read with a 15-second observation and include an ordinary [Taproot control](TAPROOT-RECONNECT.md).
- [Pair status](PAIR-STATUS.md) checks two dependent transactions in the pool or in one specified active block. The miner recovery exercise uses this read-only check before and after restoring a lost pool from a peer.
- Dependent payments cover a miner and receiver restart, wallet restoration and rollback. See [pair relay](RELAY-PAIR.md) for the wire profile and [offline recovery](RECOVER-PAIR.md) for the disconnected profile.
- [Pending payment recovery](REANNOUNCE.md) checks and relays one already signed wallet transaction. See reorganization and wallet checks for the observed outcomes.
- [v0.8 recovery](STABILITY.md) uses `qbitd-lab` with P2P disabled and a private confirmed-block relay. Its long-running exercise measures the relay path.
- The original offline wallet and reference executables keep their launch restrictions.

## Native wallet

Follow the [wallet guide](WALLET.md) to create an encrypted wallet, mine disposable rewards and make a payment. The [wallet patch](qbit-wallet-32.1.patch) integrates the new methods into Core's wallet RPC table and verifies the encrypted key pool on load and unlock.

## Private block relay

Follow the [relay guide](NETWORK.md) to connect two to five preconfigured private hosts and reproduce the three-VM recovery exercise. The native daemon keeps P2P disabled. A separate relay uses mutually authenticated TLS to fetch confirmed blocks. Each daemon enforces its own validation and chain selection. See the recovery and sync results.

## Run the checks

Use Node.js 24.8 or later with native ML-DSA-65 support. Run the commands from the Qbit repository root. No npm installation is required. The optional Linux x86-64 archive includes prebuilt binaries under `bin/` for Debian 13 with OpenSSL 3.5 and SQLite 3. The source archive includes the unmodified upstream tarball under `upstream/`.

```sh
node --test --test-isolation=none --test-reporter=spec
bin/qbit-check-reference reference
bin/qbit-check-lab lab
node core/test-core.mjs bin/qbitd-lab bin/qbitd-reference
node core/check-wallet.mjs bin/qbitd-lab
node core/check-wallet-cli.mjs bin/qbitd-lab
node core/check-wallet-storage.mjs bin/qbitd-lab
node core/check-crash.mjs bin/qbitd-lab
node core/check-relay.mjs bin/qbitd-lab
node lab/verify-native-relay.mjs
```

The compiled and RPC checks require binaries. The archived report checker can also run from source alone. To build locally, use a new output directory. The tested Linux toolchain uses Bash, a C++20 compiler, CMake 3.22+, Ninja, Boost headers, SQLite development files, OpenSSL 3.5+ development files, patch and tar. On Debian 13 the relevant packages include `build-essential cmake ninja-build libboost-dev libsqlite3-dev libssl-dev patch curl`. Node.js must also meet the version requirement above.

```sh
# In the source archive, use the bundled tarball.
JOBS=4 QBIT_FAST_BUILD=1 ./core/build.sh ../qbit-build upstream/bitcoin-32.1.tar.gz
node core/test-core.mjs ../qbit-build/bin/qbitd-lab ../qbit-build/bin/qbitd-reference
```

From a Git checkout, omit the tarball argument to download it from the [official release directory](https://bitcoincore.org/bin/bitcoin-core-32.1/). The build verifies SHA-256 `a5f2f61e32cf7f790641c9ec306a3c88ca7b5a556946956b1f35ffd7e27813f9` before extraction. This check pins the downloaded bytes. The release signatures have not been independently verified. The [upstream license](COPYING) applies to Bitcoin Core.

The script checks the upstream source parameters, applies [the patch](qbit-core-32.1.patch) without fuzz, adds [the verifier](qbit.h) and [native checks](check-rules.cpp), then builds and runs both rule checks. Set `QBIT_PREPARE_ONLY=1` to stop after preparing the source. Omit `QBIT_FAST_BUILD=1` for the toolchain's usual release optimizations. Use a fresh output directory for each run.

## What each binary checks

| Binary | Setup | Evidence |
| --- | --- | --- |
| `qbitd-reference` | Bitcoin's mainnet genesis header and proof-of-work limit, isolated process in regtest mode | Starts and verifies height zero only. No mainnet-difficulty blocks were mined. |
| `qbitd-lab` | Regtest genesis, deliberately easy PoW, controlled timestamps | Validates payments, disconnections, restart and the first retarget at 2,016. |
| `qbit-check-*` | Compiled against the corresponding node libraries | Compares subsidies at every height from 0 through 13,999,999 and checks retarget boundaries using synthetic header indexes. This is arithmetic coverage, independent of the number of mined blocks. |

Both daemons require `-regtest -datadir=<dedicated-directory> -networkactive=0 -listen=0`. The network manager keeps P2P inactive even on an RPC request to enable it. Standard transaction policy is required. Use different directories for each profile. The harness also checks nine startup refusals per daemon. The test chains use the `qbcrt` witness address prefix and Qbit message magic. Active script rules apply from the beginning of the experiment. Historical Bitcoin activation heights, network deployments and mainnet chain history are outside this test.

The reference build uses Bitcoin Core's normal difficulty arithmetic. In the easy build only, the near-256-bit regression target could overflow Core's intermediate multiplication. A quotient and remainder calculation applies the same bounded ratio with integer rounding. The easy run uses mock time to exercise the quarter-timespan clamp. Neither runtime nor block frequency in the lab predicts the block rate on a live chain.

## Experimental spending path

- A native witness version 2 program with 32 bytes commits to SHA-256 of the 1,952-byte raw ML-DSA-65 public key. It uses Bech32m. P2SH wrapping, script trees and annexes are excluded from this path.
- The witness has two items in order, signature and raw public key. A 3,309-byte signature implies SIGHASH_DEFAULT. A non-default BIP341 hash type may be appended as one byte. An explicit zero is invalid. The integration check covers DEFAULT and ALL.
- The signed message concatenates ASCII `Qbit/ML-DSA-65/v1`, a single zero byte and the 32-byte BIP341 key-path digest. Verification uses OpenSSL's pure ML-DSA-65 implementation with an empty FIPS 204 context. Core counts the larger witness at standard weight. The single-input payment with two outputs uses 5,818 weight units and 1,455 virtual bytes.
- [The offline signer](keypath.mjs) accepts explicit unspent outputs, integer `bigint` amounts in satoshis, private Node KeyObjects and explicit fees. It signs version 2 transactions using SIGHASH_DEFAULT. See [the two-input example](test-core.mjs) for usage. The caller must independently verify previous outputs. The signer does not select coins, store keys or broadcast transactions.

## Coverage and remaining work

See the native node results, compiled rule checks and JavaScript regression run. The integration test checks both mempool admission and candidate block validation. It also disconnects and reactivates 2 and 50 blocks locally. Core's manual invalidation path only attempts to requeue transactions from the first ten disconnected blocks. Both exercises restore the original tip. These checks do not simulate competition between independent peers.

Existing ECDSA and Schnorr paths still work under Core's normal rules. Only the new witness type enforces ML-DSA-65. The built-in wallet now generates and signs this output type through dedicated Qbit RPCs. The external signer remains a separate test implementation. The JavaScript v0.7 explorer reads its own historical JSON ledger. It cannot read these native databases.

The next engineering work includes expanded wallet recovery coverage, independent transaction vectors, review of validation resource costs, a separate read-only explorer adapter and longer recovery tests under network disruption. Full upstream regression coverage and independent security review remain outstanding. The system is unsuitable for real funds.
