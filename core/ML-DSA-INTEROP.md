# ML-DSA-65 interoperability on private regtest

QBIT uses pure ML-DSA-65 with an empty FIPS 204 context. The bytes signed by the
witness-v2 path are ASCII `Qbit/ML-DSA-65/v1`, a zero byte and the 32-byte
BIP341 key-path digest in internal byte order. The prefix is part of the
message. Moving it into the context changes the signature input.

This lab keeps QBIT's existing transaction format, native wallet, OpenSSL
provider, network restrictions and Bitcoin economic rules. It adds no
dependency to payment signing or validation. The JDK is an optional test peer.

## Compare both Java launch modes offline

Use Node.js 24.x (24.8 or later) and an optional full JDK 25 with the standard
SUN provider. Check that both tools on `PATH` report version 25, then run from
the repository root:

```sh
java -version
javac -version
node --test test/keypath-domain.test.mjs test/mldsa-offline.test.mjs
```

Look for passing **Java source launcher** and **compiled Java classes** subtests.
Each runs the synthetic probe once, checks both Node witnesses and verifies a
fresh Java signature in Node. The test compares verdict counts across runs.
It removes the temporary class directory afterward and needs no daemon,
network or private records.

This test stays outside `PUBLIC-TESTS.txt`. A missing tool or another major
version produces an explicit skip. Compilation or probe errors fail the test.

## Check the recorded trial

From the project root, use Node 24.8 or later in the 24 series.

```sh
node --test --test-isolation=none --test-reporter=spec test/keypath-domain.test.mjs test/mldsa-replay.test.mjs
node lab/verify-mldsa.mjs
```

The replay runs the [public verification cases](../test-support/ml-dsa-65/README.md)
through Node, derives the Java key's witness program, reconstructs the recorded
payment digest and transaction ID, and checks its signature and the relay,
fee and balance observations. It also checks a separate three-guest
reorganization record. The archived observations describe the original run.
The replay starts no JDK, native node or VM.

## Run a fresh cross-check

With a full JDK 25 on the path, run `node lab/check-mldsa.mjs` to use a
synthetic outpoint without starting a node. To exercise actual QBIT validation,
prepare the [private P2P build](P2P-BUILD.md#build-offline) first. The example
assumes its source and binaries are in a sibling directory named
`qbit-p2p-build`. The C++ helper uses a C++20 compiler and OpenSSL 3.5 with
development headers. Choose a new output path. Run only on an isolated host
with valueless test coins.

```sh
set -eu
umask 077
out=$(mktemp -d)
build="$PWD/../qbit-p2p-build"
bash lab/build-mldsa-check.sh "$build/bitcoin-32.1" "$out/check-core"
javac -d "$out" lab/MlDsaInterop.java
node lab/check-mldsa.mjs --classes "$out" --core "$out/check-core" \
  --p2p "$build/bin/qbitd-p2p" > "$out/interop.json"
node --input-type=module - "$out/interop.json" <<'JS'
import { readFileSync } from 'node:fs';
import { verifyInterop } from './lab/verify-mldsa.mjs';
verifyInterop(JSON.parse(readFileSync(process.argv[2])));
JS
```

The release replay pins the daemon digest from `evidence/v0.9/guard.json`.
A locally compiled daemon may have a different digest. The live assertions
still run in that case, while the pinned release check rejects the mismatch.
The Linux archive includes the matching `bin/qbitd-p2p`. The C++ helper checks
the prepared Core header against the repository before compiling.

1. Node checks the 226 public verdicts. It records malformed lengths and
   oversize contexts separately from signatures the provider rejects.
2. Java's SUN provider independently checks the 197 entries with a 1,952-byte
   raw key, 3,309-byte signature and empty context. Java also verifies both
   inputs from [a fresh Node payment](../test-support/keypath-fixture.mjs).
   The fixture reconstructs the signed messages separately from the signer.
3. Java generates a one-use key. A pays 7 test QBIT to its commitment. Miner
   B confirms the credit at 102. Java signs one digest for a payment to C
   using the actual confirmed outpoint. Node verifies the signature and
   submits the transaction only to A. B must relay the same transaction to C
   before mining at 103. All three processes must agree on the chain tip and
   UTXO set. The fee is fixed at 10,000 satoshis for this fixture.
4. The [C++ check](../lab/check-mldsa-core.cpp) calls QBIT's own
   `MatchKey` and `Verify` helpers for the two Node inputs and the Java
   payment. Separate controls substitute a different digest or commitment.
   Both must fail. The C++ and Node paths use OpenSSL, so the JDK supplies
   the independent provider.

## Design references and limits

[Anthropic note 000014](https://github.com/anthropics/crypto-notes/tree/a9d52cd52f439085d5bcb306a8c318cd258878e9/notes/000014-standards)
inspired the pinned standards fixtures. [Note 000011, chapter 14](https://github.com/anthropics/crypto-notes/blob/a9d52cd52f439085d5bcb306a8c318cd258878e9/notes/000011-bitcoin-upgrade/14-testing.md)
motivated checking individual authorization conditions separately. Its
SHRINCS cases do not apply to ML-DSA. [Note 000007](https://github.com/anthropics/crypto-notes/blob/a9d52cd52f439085d5bcb306a8c318cd258878e9/notes/000007-verified-ml-dsa/code/README.md)
concerns specific generated machine code. None of its proofs transfer to
the QBIT binary. No experimental signer or secret test inputs were imported.

See the current acceptance record.
This experiment establishes functional interoperability for the tested
cases. It does not certify a cryptographic module, establish production
security or change how legacy outputs can be spent.
