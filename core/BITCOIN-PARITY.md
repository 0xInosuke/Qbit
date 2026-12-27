# Bitcoin compatibility target

The reference is the [Bitcoin Core 32.1 release](https://bitcoincore.org/bin/bitcoin-core-32.1/), specifically its **mainnet rules**. The native experiment uses an isolated test chain. No result on that chain authorizes a Bitcoin payment or establishes production readiness.

## Scope of the change

Keep Bitcoin's monetary policy, proof of work, transaction and block formats, script semantics, transaction relay, wallet behavior and RPC behavior wherever the signature change permits. Prefer Core's existing implementations. Record any unavoidable changes to authorization, key and signature encoding, witness handling and addresses separately. Keep private network identifiers distinct to avoid misrouting funds or connecting to Bitcoin peers.

**Distribution is undecided.** Develop and test the protocol first. The earlier proposal to allocate coins against a BTC balance snapshot and match future miner rewards remains a discussion draft only. No snapshot, claim, additional allocation, auxiliary proof of work, reward matching or conversion of demo balances is implemented. The test chain uses Core's coinbase rules and disposable funds. There is no launch configuration.

See [the native validation lab](README.md) for the implemented subset, known differences and verification commands. The compatibility target below is an engineering requirement. Matching all of Bitcoin's behavior remains open.

## Acceptance checks

| Area | Bitcoin mainnet target | Earlier JavaScript demo |
| --- | --- | --- |
| Amounts | Integer satoshis. 100,000,000 per coin. The money range check is 0 to 21 million coins inclusive. | The same unit size, denominated in test Q. |
| Subsidy | 50 coins at height 0, then integer halving at every multiple of 210,000. Height 209,999 pays 50 and 210,000 pays 25. | Genesis pays zero. The first halving occurs one block late at 210,001. |
| Spendability | Genesis outputs never enter the UTXO set. A coinbase created at height 1 can first be spent in block 101. | A reward can be spent in the next block. |
| Fees | Total coinbase output may be below or equal to subsidy plus validated fees. Fees transfer existing value. | Exact subsidy only and no fees. |
| Block accounting | Maximum 4,000,000 weight units and 80,000 signature operation cost units. Weight equals three times stripped size plus total size. | A 1,000,000-byte JSON ceiling and separate item-count limits. |
| Block timing | Target spacing 600 seconds. The mainnet retarget interval is 2,016 blocks. At height 2,016 the measurement uses timestamps at heights 0 and 2,015, bounded to a quarter through four times 14 days. | A 10-second demonstration timer and six-block difficulty periods. |
| Timestamp | Later than the median of up to 11 predecessors and no more than two hours ahead of node time. | Strictly increasing seconds after activation with a 120-second future limit. |
| Encoding | Bitcoin's 80-byte header, compact target, Merkle commitments, binary transactions and witness accounting. | A custom JSON ledger, custom headers and identifiers. |

Bitcoin Core's nominal subsidy schedule sums to 20,999,999.9769 coins, including the unspendable 50-coin genesis subsidy. This arithmetic does not measure circulating supply. A new chain starting at height 1 follows the first subsidy era. It cannot start at the subsidy of Bitcoin's current height and still replicate the schedule from genesis.

The target spacing is an average over proof-of-work mining. Individual intervals vary. Private regression tests use a deliberately easy target. Building blocks on demand in such a test does not establish production difficulty, retarget behavior or real-world block intervals. A larger signature and public key consume more witness weight, so a block can fit fewer payments even when the weight limit stays fixed.

## Reproduce the reference checks

From the Qbit repository root, run the standalone vectors and then check a local unpacked copy of Bitcoin Core 32.1.

```sh
node --test --test-isolation=none test/bitcoin-rules.test.mjs
node core/bitcoin-rules.mjs /path/to/bitcoin-32.1
```

The vectors check boundary values with integer arithmetic. The second command checks selected declarations and validation expressions in the source tree without modifying or executing it. Neither check replaces tests of the compiled node. The JavaScript explorer remains a separate demo and cannot interpret Bitcoin Core chainstate files.

The following upstream files define the reference behavior.

- [Mainnet and regtest parameters](https://github.com/bitcoin/bitcoin/blob/v32.1/src/kernel/chainparams.cpp) and [difficulty adjustments](https://github.com/bitcoin/bitcoin/blob/v32.1/src/pow.cpp)
- [Subsidy, genesis handling, fee ceiling and header validation](https://github.com/bitcoin/bitcoin/blob/v32.1/src/validation.cpp) and [subsidy test vectors](https://github.com/bitcoin/bitcoin/blob/v32.1/src/test/validation_tests.cpp)
- [Coinbase input checks](https://github.com/bitcoin/bitcoin/blob/v32.1/src/consensus/tx_verify.cpp), [consensus limits](https://github.com/bitcoin/bitcoin/blob/v32.1/src/consensus/consensus.h) and [weight calculation](https://github.com/bitcoin/bitcoin/blob/v32.1/src/consensus/validation.h)
- [Block header fields](https://github.com/bitcoin/bitcoin/blob/v32.1/src/primitives/block.h) and [median time past](https://github.com/bitcoin/bitcoin/blob/v32.1/src/chain.h)
