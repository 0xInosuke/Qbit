# Reporting a security concern

QBIT is experimental software for isolated tests with disposable keys and
valueless coins. Keep real funds, production wallets and public network
access out of these experiments.

## Report privately

Open the repository's [Security page](https://github.com/blockchainjd/Qbit/security).
If **Report a vulnerability** is available, use it to send a private report
to the maintainers. If the option is absent, ask a maintainer through
an established private channel for a secure contact method. If you have
no such channel, you may request that private reporting be enabled in a
public issue. Include only the request for a contact method.

Keep the affected component, technical details and reproduction steps out
of public issues, pull requests and comments until disclosure is coordinated.
Never send seed phrases, private keys, credentials, wallet files, RPC
cookies, session URLs, personal data or unredacted logs.

## What to include in a private report

- Public version or commit, operating system, runtime and build profile.
- Expected behavior, observed impact and the boundary involved, such as
  wallet authorization, consensus validation or network isolation.
- A minimal description using disposable data in an isolated local setup.
  State whether observations came from a process, VM or physical host.
- A way to follow up privately and any disclosure timing concerns.

Stop if reproducing a problem would require access to someone else's
system or data. Please coordinate a fix and disclosure with maintainers.
For ordinary bugs with no security implications, use the
[public issue forms](https://github.com/blockchainjd/Qbit/issues/new/choose).
