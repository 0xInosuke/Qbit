#!/usr/bin/env bash
# Use the Bitcoin Core 32.1 source prepared by the offline build and system libcrypto.
set -euo pipefail
umask 077
if [[ $# != 2 ]]; then
    echo "Usage: bash lab/build-mldsa-check.sh BITCOIN_SOURCE_DIR OUTPUT_BINARY" >&2
    exit 2
fi
here=$(cd -- "$(dirname -- "$0")" && pwd)
src=$(cd -- "$1/src" && pwd)
if [[ -e "$2" || -L "$2" ]]; then
    echo "Choose a new output file" >&2
    exit 1
fi
cmp "$here/../core/qbit.h" "$src/script/qbit.h"
# The scalar SHA-256 implementation avoids platform-specific assembly dependencies.
"${CXX:-c++}" -std=c++20 -O2 -DDISABLE_OPTIMIZED_SHA256 -I"$src" \
    "$here/check-mldsa-core.cpp" "$src/crypto/sha256.cpp" -lcrypto -o "$2"
