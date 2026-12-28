# ML-DSA-65 verification fixtures

These 226 public examples check pure ML-DSA-65 verification. The counts below
are expected verdicts from the source files. Running them does not confer
NIST validation.

| Output | Selection | Accept | Reject |
| --- | --- | ---: | ---: |
| `acvp.json` | NIST ACVP set 42, group 3, external pure interface, cases 31–45 | 3 | 12 |
| `wycheproof-1.json` through `wycheproof-3.json` | All 210 Wycheproof cases, 70 per file in source order | 79 | 131 |
| `standards.json` | Anthropic note 000014, only the public `ML-DSA-65.Verify` example on line 7 | 1 | 0 |

Each JSON array contains a source-prefixed `id`, the expected Boolean
`valid`, and four Base64 byte strings. `publicKey` contains the raw key,
`message` the signed bytes, `context` the FIPS 204 context and `signature`
the supplied signature. An empty string represents zero bytes. The importer
matches ACVP verdicts by case ID and preserves malformed inputs as supplied.
For these fixtures, pass the message and context separately. QBIT's own
transaction prefix belongs in its transaction message and uses an empty context.

## Rebuild offline

Place these five raw files in one input directory, keeping each filename and
the original bytes. The links pin the exact upstream revisions.

- NIST ACVP-Server [prompt.json](https://raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-sigVer-FIPS204/prompt.json) and [expectedResults.json](https://raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-sigVer-FIPS204/expectedResults.json).
- C2SP Project Wycheproof [mldsa_65_verify_test.json](https://raw.githubusercontent.com/C2SP/wycheproof/cb2308fa39a7451e03405ef4796d62dc9924d82d/testvectors_v1/mldsa_65_verify_test.json) and [LICENSE](https://raw.githubusercontent.com/C2SP/wycheproof/cb2308fa39a7451e03405ef4796d62dc9924d82d/LICENSE).
- Anthropic crypto-notes [fast.vec](https://raw.githubusercontent.com/anthropics/crypto-notes/a9d52cd52f439085d5bcb306a8c318cd258878e9/notes/000014-standards/vectors/Fips204/sample/fast.vec). Keep the complete input outside the repository. The importer excludes all signing cases.

From the project root, set `INPUT` to the directory above and use Node 24.
The [importer](../../lab/import-mldsa-vectors.mjs) checks SHA-256 digests
before writing and refuses to overwrite existing files.

```sh
set -eu
output=$(mktemp -d)
node lab/import-mldsa-vectors.mjs "${INPUT:?Set INPUT to the directory of raw files}" "$output"
for file in acvp.json standards.json wycheproof-1.json wycheproof-2.json wycheproof-3.json LICENSE-Wycheproof
do
  cmp "test-support/ml-dsa-65/$file" "$output/$file"
done
```

## Attribution

The Wycheproof files are reformatted extracts distributed under the
[Apache License 2.0](LICENSE-Wycheproof). The importer renames fields, expands
group keys into each case, normalizes absent contexts to empty bytes and
converts hex to Base64. Retain the source notices and applicable terms.
[Anthropic's repository license](https://github.com/anthropics/crypto-notes/blob/a9d52cd52f439085d5bcb306a8c318cd258878e9/README.md)
preserves third-party terms for published vectors. See the
[FIPS 204 source notes](https://github.com/anthropics/crypto-notes/blob/a9d52cd52f439085d5bcb306a8c318cd258878e9/notes/000014-standards/vectors/Fips204/README.md)
for those origins.
