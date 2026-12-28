# Contributing to Qbit

Start with a [good first issue](https://github.com/blockchainjd/Qbit/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
or browse [tasks seeking help](https://github.com/blockchainjd/Qbit/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22).
Anyone can propose a change through a fork. You do not need write access.

## Pick a task

1. Read the open issue and its checklist. Check the comments and linked pull requests for work already in progress.
2. Comment with the part you want to take and how you will test it. Ask for feedback before changing protocol rules, wallet behavior, network boundaries, dependencies or public interfaces.
3. For a new bug or idea, [open an issue](https://github.com/blockchainjd/Qbit/issues/new/choose) with a minimal example or a concrete outcome. Report suspected vulnerabilities [privately](SECURITY.md).

## Work in your fork

[Fork Qbit](https://github.com/blockchainjd/Qbit/fork) on GitHub. Replace
`YOUR-HANDLE` with your GitHub username and choose a descriptive branch name.

```sh
git clone https://github.com/YOUR-HANDLE/Qbit.git
cd Qbit
git remote add upstream https://github.com/blockchainjd/Qbit.git
git fetch upstream main
git switch -c docs/first-run upstream/main
```

Use English for code, documentation, interface text and public reports.
Keep changes small and preserve existing behavior outside the issue.
Use disposable regtest data only. Keep RPC and viewers on loopback.
Keep cross-guest links isolated and mutually authenticated. Preserve the
offline guard and the separate native P2P build.

## Check your work

Use Linux, Node.js 24.x starting at 24.8 with ML-DSA-65 support, Python
3.11+, the OpenSSL CLI and a POSIX shell. The public JavaScript suite
requires no npm install, private archive, native build or VM image.
Some tests start short-lived loopback services and use temporary files.

```sh
node --version
python3 --version
openssl version
node verify.mjs example.json
node --test --test-isolation=none --test-reporter=spec $(cat PUBLIC-TESTS.txt)
git diff --check
```

Run the affected tests first, then the full [public list](PUBLIC-TESTS.txt).
Add new self-contained test files to that list in sorted order. Keep tests
that need private recordings, optional runtimes or special hardware separate.
Unfiltered `node --test` and `npm test` can require records absent from
this checkout. If you cannot run a check, say which one and why.

If a wallet fixture reports an unavailable RPC, check the temporary
directory first. Use a fresh private directory under a trusted parent
owned by you or root. For example, in a private home directory run
`export TMPDIR="$(mktemp -d "$HOME/qbit-tests.XXXXXXXX")"` and repeat
the test. Keep the wallet's ownership and permission checks enabled.

## Submit a pull request

- Review `git status --short` and `git diff --cached`. Exclude credentials, wallets, transaction exports, logs, machine-specific paths, private network details and raw run records.
- Push your branch to your fork with `git push -u origin HEAD`. Open a pull request against `blockchainjd/Qbit:main`. Link the issue, explain what changes for users and list the commands and results.
- Include a regression test for behavior changes. Use synthetic examples for UI changes. Distinguish simulated inputs, local processes, same-host VMs and independent machines. Give actual elapsed time for stability claims.
- For consensus, signing, wallet storage or network changes, describe compatibility, failure behavior and isolation checks. Request maintainer review before merging. A passing public suite alone cannot validate private lab behavior.

By submitting original work, you agree to license it under the project's
[MIT license](LICENSE) and confirm that you have the right to do so.
Identify any third-party material and preserve its attribution and
[license terms](THIRD_PARTY_NOTICES.md).
## Run one public test

To reproduce one failure without running the whole public list, first confirm the test file is listed in `PUBLIC-TESTS.txt`. For example, `test/difficulty.test.mjs` is public, so run only that file from the repository root:

```sh
node --test --test-isolation=none --test-reporter=spec test/difficulty.test.mjs
```

Narrow it to one named test with `--test-name-pattern`:

```sh
node --test --test-isolation=none --test-reporter=spec --test-name-pattern="targets include partial nibbles" test/difficulty.test.mjs
```

For another failure, copy its file path from `PUBLIC-TESTS.txt` and a distinctive part of the failing test name from the output. Keep `--test-isolation=none` so the single run matches the full public command in "Check your work", and run that full command before opening a pull request.

Avoid unfiltered `npm test` unless you have the matching local archive: it also replays private run records, so it can fail for reasons unrelated to your change.
