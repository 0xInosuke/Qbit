#!/usr/bin/env bash
# Build the disconnected payment review profile from local sources.
set -euo pipefail
umask 077
if [[ $# != 2 ]]; then
    echo "Usage: core/build-review.sh <new-output-directory> <path/to/bitcoin-32.1.tar.gz>" >&2
    exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
QBIT_PREPARE_ONLY=1 bash "$here/build.sh" "$1" "$2"
out=$(cd "$1" && pwd)
src="$out/bitcoin-32.1"
patch -d "$src" -p1 -F0 -f < "$here/qbit-review-32.1.patch"
if [[ ${QBIT_PREPARE_ONLY:-0} == 1 ]]; then
    echo "Prepared QBIT offline payment review source in $src"
    exit 0
fi
mkdir "$out/bin"
flags=(-G Ninja -DBUILD_TESTS=OFF -DBUILD_GUI=OFF -DENABLE_IPC=OFF
    -DWITH_EMBEDDED_ASMAP=OFF -DENABLE_WALLET=ON -DBUILD_BITCOIN_BIN=OFF
    -DCMAKE_BUILD_TYPE=Release -DWITH_CCACHE=OFF -DQBIT_EASY_TEST_POW=ON)
if [[ ${QBIT_FAST_BUILD:-0} == 1 ]]; then
    flags+=('-DCMAKE_CXX_FLAGS_RELEASE=-O0 -g0' '-DCMAKE_C_FLAGS_RELEASE=-O1 -g0' -DCMAKE_CXX_FLAGS=-pipe)
fi
cmake -S "$src" -B "$out/build" "${flags[@]}"
cmake --build "$out/build" --target bitcoind qbit-check -j "${JOBS:-2}"
"$out/build/bin/qbit-check" lab
cp "$out/build/bin/bitcoind" "$out/bin/qbitd-review"
echo "Built the offline QBIT payment review profile in $out/bin"
