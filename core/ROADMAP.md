# QBIT development priorities

These are acceptance criteria for isolated experiments. See the
[relay measurements](STABILITY.md) and [native P2P guide](P2P-BUILD.md)
for existing coverage. Keep the offline guard, use disposable keys and
valueless coins, and keep native links on loopback or inside mutually
authenticated private tunnels. No public launch or allocation is planned here.

## P0 · Recover when a peer returns late

[Three-guest trials](STABILITY.md#a-moving-peer-misses-the-first-recovery-poll)
passed with A at 33 and 41. A separate four-guest run passed at 41.
Next, restart C a second time before B returns. Apply the same
zero-repeat checks across both boots.

Cut power to receiver VM C after Core flushes height 33 but before the
relay replaces its checkpoint at 24. While C is off, let B catch up from
16 to 28 and A advance to 41. Keep B unreachable on the first poll after
C reboots and restore it for the second.

- C must start at 33 and receive exactly blocks 34–41 once, in order.
  Count every transferred block by hash, including any Core discards.
  Require zero repeats and empty second and third polls.
- After B catches up, compare height, tip hash, chainwork, UTXO digest
  and empty mempools on all three nodes. Require level-four chain checks.
- Report process, single-host VM and physical-host results separately.
  Only uninterrupted observations of the tested revision count toward
  its 24-hour and 72-hour stability goals.

## P0 · Distinguish QBIT addresses from draft Bitcoin P2MR

The [QBIT spending path](README.md#experimental-spending-path) commits
to a raw ML-DSA-65 public key hash. The [BIP 360 draft](https://github.com/bitcoin/bips/blob/c050b5afcd11571f65e0d3b7cf6a6e5b735c6d79/bip-0360.mediawiki)
commits to a script tree root. Both can encode witness version 2 with
a 32-byte program. Record the draft revision used for each comparison.

| Test input | Required wallet and explorer behavior |
| --- | --- |
| Same 32 bytes encoded under `qbcrt` and Bitcoin regtest `bcrt` | Decode against the configured network. Reject the foreign address before signing. Never rewrite the prefix to convert a destination. |
| Raw `OP_2 PUSH32` script without trusted chain context | Show an unknown policy. Do not infer ownership or quantum protection, select a signer or fall back to a traditional spend. |
| Known QBIT input and matching wallet policy | Recognize the commitment and allow the normal test payment. Refuse a mismatched policy or key without signing or broadcasting. |

Start with paired Bech32m fixtures that decode to the same script bytes.
Check both import directions and count signer and broadcast calls. Both
counts must stay zero for every rejected input. Address prefixes disappear
from a raw script, so bind the chain and spending policy separately.
Keep consensus rules and witness assignments unchanged.

## P1 · Exercise migration and measure costs

1. On isolated native P2P, spend a traditional test output into QBIT and
   spend it again. Check relay, mining, reorganization and wallet recovery.
   Reconcile balances, fees and UTXOs without a duplicate debit.
2. Compare matched Taproot and ML-DSA-65 payments at the same fee rate
   and block weight limit. Report virtual size, throughput, CPU, memory,
   disk use and network bytes. Include median and p95 propagation times.

## P2 · Compare alternatives and explain protection

Track published SHRINCS specifications and compare resource use in a
separate lab. Retain [ML-DSA-65 interoperability checks](ML-DSA-INTEROP.md).
Show whether a policy permits traditional spending, requires a
post-quantum signature or requires both signatures. Check every allowed
path before labeling it. An optional post-quantum path alone gives no
guarantee that every spend requires it.

## P3 · Seek independent review

Have external reviewers reproduce the checks, audit the implementation
and repeat recovery across physical hosts before expanding the private testnet.
