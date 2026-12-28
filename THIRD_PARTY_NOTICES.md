# Third-party notices

The [MIT license](LICENSE) covers Qbit's original software and documentation.
Third-party material keeps its own terms. Preserve the applicable notices
when copying or redistributing any part of the project.

## Bitcoin Core

The four patches in [core](core/) contain context from Bitcoin Core 32.1.
The upstream [MIT notice](core/COPYING) is included verbatim. Retain the
copyright lines in the files to which the patches apply, including the
credits to Satoshi Nakamoto and the Bitcoin Core developers where present.
The build scripts use a separate [upstream source release](https://bitcoincore.org/bin/bitcoin-core-32.1/).
If distributing a build, also review and include the notices for the
upstream components, linked libraries and any bundled tools in that build.

## ML-DSA-65 verification data

The [fixture inventory](test-support/ml-dsa-65/README.md) records the exact
revisions, selections and conversion steps. On 23 December 2026 the Qbit
developers selected and converted public examples into the JSON files below.
The conversion assigns case IDs, records expected verdicts and encodes
the public key, message, context and signature in Base64. The original
source terms continue to apply to the data.

| Files under `test-support/ml-dsa-65/` | Source and applicable terms |
| --- | --- |
| `acvp.json` | 15 cases from the **National Institute of Standards and Technology (NIST)** [ACVP-Server](https://github.com/usnistgov/ACVP-Server/blob/c719d09ba78c58c8a2083f0967c23fafb2e088bc/README.md#license). The importer joins the external pure verification inputs to results by case ID. Retain the [complete NIST notice](test-support/ml-dsa-65/LICENSE-NIST). |
| `wycheproof-1.json` through `wycheproof-3.json` | 210 cases from [C2SP Project Wycheproof](https://github.com/C2SP/wycheproof/tree/cb2308fa39a7451e03405ef4796d62dc9924d82d). The importer expands group keys, normalizes absent contexts to empty bytes and splits the cases across three files. Retain the [Apache License 2.0](test-support/ml-dsa-65/LICENSE-Wycheproof). |
| `standards.json` | One public verification example from line 7 of [Anthropic crypto-notes, note 000014](https://github.com/anthropics/crypto-notes/blob/a9d52cd52f439085d5bcb306a8c318cd258878e9/notes/000014-standards/vectors/Fips204/README.md). All four byte strings match the [PyCA cryptography_vectors 50.0.2 known-answer file](https://github.com/pyca/cryptography/blob/50.0.2/vectors/cryptography_vectors/asymmetric/MLDSA/kat_MLDSA_65_det_pure.rsp). The [source offers two licenses](https://github.com/pyca/cryptography/blob/50.0.2/vectors/LICENSE). Qbit distributes this sample under the [BSD 3-Clause terms](test-support/ml-dsa-65/LICENSE-PyCA). |

The [crypto-notes license statement](https://github.com/anthropics/crypto-notes/blob/a9d52cd52f439085d5bcb306a8c318cd258878e9/README.md)
preserves third-party terms for published vectors. The repository includes
only the public verification example from that sample file. Passing these
tests does not constitute NIST validation or endorsement.

## Development tools

The JavaScript tests use the Node.js standard library. Node.js, Python,
OpenSSL, Java, compilers and VM tools are installed separately. Review their
own licenses if you include any of them in a distribution.
