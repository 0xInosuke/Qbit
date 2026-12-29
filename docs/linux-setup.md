# Verify QBIT on Ubuntu 24.04

The bundled example needs only Node.js 24.x (24.8 or later). You can verify
it without installing npm packages, building Bitcoin Core or starting a node.
Use the supplied `example.json` and leave real wallets and data directories alone.

## Set up the tools

In Bash, install the checkout tools and public test prerequisites. If you
already have a checkout, skip the last two lines and enter its root directory.

```bash
sudo apt update
sudo apt install git curl ca-certificates python3 dash openssl
git clone https://github.com/blockchainjd/Qbit.git
cd Qbit
```

If `node --version` already shows a suitable 24.x release, skip this block.
Otherwise use [nvm](https://github.com/nvm-sh/nvm) to select Node for your
shell. Skip the clone if nvm is already installed in `~/.nvm`. If nvm is
already loaded, run just the last two lines.

```bash
export NVM_DIR="$HOME/.nvm"
git clone --depth 1 --branch v0.42.0 https://github.com/nvm-sh/nvm.git "$NVM_DIR"
. "$NVM_DIR/nvm.sh"
nvm install 24
nvm use 24
```

## Verify the example

From the repository root, confirm the first command shows `v24.8.0` or newer
within 24.x before running the second:

```bash
node --version
node verify.mjs example.json
```

Expect `Verified at height 2 with a circulating supply of 100 Q.` followed
by the tip hash.

**Seeing an older Node version?** Run `type -a node` to see which executable
comes first on `PATH`. In a new shell, reload nvm and select 24 again:

```bash
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm use 24
export PATH="$NVM_BIN:$PATH"
hash -r
command -v node
node --version
```

## Check the public test prerequisites

Node runs the tests. Some tests call Python 3.11+ for lab scripts, a POSIX
shell (`sh`) for setup scripts and the OpenSSL CLI for temporary TLS certificates.

```bash
python3 -c 'import sys; print(sys.version); assert sys.version_info >= (3, 11)'
sh -c 'echo "sh works"'
openssl version
```

Then [run the public tests](../README.md#run-the-public-tests) from the same
directory. The public list excludes replays that need private records.
