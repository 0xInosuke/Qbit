// Copyright (c) 2026 The Qbit developers
// Distributed under the MIT software license, see the accompanying file COPYING.
#ifndef BITCOIN_SCRIPT_QBIT_H
#define BITCOIN_SCRIPT_QBIT_H

#include <crypto/sha256.h>
#include <uint256.h>
#include <openssl/evp.h>

#include <algorithm>
#include <array>
#include <memory>
#include <span>

namespace qbit {
inline constexpr size_t PUBKEY_SIZE = 1952;
inline constexpr size_t SIG_SIZE = 3309;
inline constexpr size_t PROGRAM_SIZE = 32;

inline bool MatchKey(std::span<const unsigned char> raw, std::span<const unsigned char> program)
{
    if (raw.size() != PUBKEY_SIZE || program.size() != PROGRAM_SIZE) return false;
    std::array<unsigned char, PROGRAM_SIZE> digest;
    CSHA256{}.Write(raw.data(), raw.size()).Finalize(digest.data());
    return std::equal(digest.begin(), digest.end(), program.begin());
}

// Pure ML-DSA-65, empty FIPS 204 context. The domain includes the terminating
// zero byte. The following 32 bytes are Core's unmodified key-path digest.
inline bool Verify(std::span<const unsigned char> raw, std::span<const unsigned char> sig, const uint256& digest)
{
    if (raw.size() != PUBKEY_SIZE || sig.size() != SIG_SIZE) return false;
    static constexpr unsigned char DOMAIN[] = "Qbit/ML-DSA-65/v1";
    std::array<unsigned char, sizeof(DOMAIN) + 32> message;
    auto pos = std::copy_n(DOMAIN, sizeof(DOMAIN), message.begin());
    std::copy_n(digest.begin(), 32, pos);

    using Key = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;
    using Context = std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)>;
    Key key{EVP_PKEY_new_raw_public_key_ex(nullptr, "ML-DSA-65", nullptr, raw.data(), raw.size()), EVP_PKEY_free};
    Context ctx{EVP_MD_CTX_new(), EVP_MD_CTX_free};
    return key && ctx &&
        EVP_DigestVerifyInit_ex(ctx.get(), nullptr, nullptr, nullptr, nullptr, key.get(), nullptr) == 1 &&
        EVP_DigestVerify(ctx.get(), sig.data(), sig.size(), message.data(), message.size()) == 1;
}
} // namespace qbit
#endif
