#!/usr/bin/env bash
# Build two offline test binaries against one pinned Bitcoin Core release.
set -euo pipefail
umask 077
if [[ $# -lt 1 || $# -gt 2 ]]; then
    echo "Usage: core/build.sh <new-output-directory> [path/to/bitcoin-32.1.tar.gz]" >&2
    exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
mkdir -- "$1"
out=$(cd "$1" && pwd)
archive="$out/bitcoin-32.1.tar.gz"
if [[ $# == 2 ]]; then
    cp -- "$2" "$archive"
else
    curl -fL --proto '=https' --proto-redir '=https' --retry 3 \
        https://bitcoincore.org/bin/bitcoin-core-32.1/bitcoin-32.1.tar.gz -o "$archive"
fi
expected=a5f2f61e32cf7f790641c9ec306a3c88ca7b5a556946956b1f35ffd7e27813f9
if command -v sha256sum >/dev/null; then
    actual=$(sha256sum < "$archive")
else
    actual=$(shasum -a 256 < "$archive")
fi
if [[ ${actual%% *} != "$expected" ]]; then
    echo "Bitcoin Core source checksum mismatch" >&2
    exit 1
fi
echo "Verified bitcoin-32.1.tar.gz SHA256 $expected"
tar -xzf "$archive" -C "$out"
src="$out/bitcoin-32.1"
node "$here/bitcoin-rules.mjs" "$src"
patch -d "$src" -p1 -F0 -f < "$here/qbit-core-32.1.patch"
patch -d "$src" -p1 -F0 -f < "$here/qbit-wallet-32.1.patch"
cp "$here/qbit_keys.h" "$here/qbit_store.h" "$src/src/wallet/"
cp "$here/qbit_wallet.cpp" "$src/src/wallet/rpc/qbit.cpp"
cp "$here/qbit.h" "$src/src/script/qbit.h"
cp "$here/check-rules.cpp" "$src/src/qbit_check.cpp"
if [[ ${QBIT_PREPARE_ONLY:-0} == 1 ]]; then
    echo "Prepared source in $src"
    exit 0
fi
mkdir "$out/bin"
flags=(-G Ninja -DBUILD_TESTS=OFF -DBUILD_GUI=OFF -DENABLE_IPC=OFF
    -DWITH_EMBEDDED_ASMAP=OFF -DENABLE_WALLET=ON -DBUILD_BITCOIN_BIN=OFF
    -DCMAKE_BUILD_TYPE=Release -DWITH_CCACHE=OFF)
if [[ ${QBIT_FAST_BUILD:-0} == 1 ]]; then
    flags+=('-DCMAKE_CXX_FLAGS_RELEASE=-O0 -g0' '-DCMAKE_C_FLAGS_RELEASE=-O1 -g0' -DCMAKE_CXX_FLAGS=-pipe)
fi
for profile in reference lab; do
    easy=OFF
    if [[ $profile == lab ]]; then easy=ON; fi
    cmake -S "$src" -B "$out/build" "${flags[@]}" -DQBIT_EASY_TEST_POW="$easy"
    cmake --build "$out/build" --target bitcoind qbit-check -j "${JOBS:-2}"
    "$out/build/bin/qbit-check" "$profile"
    cp "$out/build/bin/bitcoind" "$out/bin/qbitd-$profile"
    cp "$out/build/bin/qbit-check" "$out/bin/qbit-check-$profile"
done
echo "Built and checked both profiles in $out/bin"
