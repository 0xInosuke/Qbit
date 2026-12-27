// Copyright (c) 2026 The Qbit developers
// Distributed under the MIT software license, see the accompanying file COPYING.
#ifndef BITCOIN_WALLET_QBIT_KEYS_H
#define BITCOIN_WALLET_QBIT_KEYS_H

#include <script/qbit.h>
#include <uint256.h>
#include <wallet/crypter.h>

#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/params.h>

#include <algorithm>
#include <array>
#include <cstddef>
#include <memory>
#include <stdexcept>
#include <vector>

namespace wallet::qbit_keys {
inline constexpr std::size_t SEED_SIZE = 32;

struct KeyPair {
    CKeyingMaterial seed;
    std::vector<unsigned char> pubkey;
};

namespace detail {
using Key = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;
using Context = std::unique_ptr<EVP_PKEY_CTX, decltype(&EVP_PKEY_CTX_free)>;

inline Key FromSeed(const CKeyingMaterial& seed)
{
    if (seed.size() != SEED_SIZE) throw std::runtime_error("Invalid ML-DSA-65 seed length");
    Context ctx{EVP_PKEY_CTX_new_from_name(nullptr, "ML-DSA-65", nullptr), EVP_PKEY_CTX_free};
    if (!ctx || EVP_PKEY_fromdata_init(ctx.get()) != 1) {
        throw std::runtime_error("ML-DSA-65 key import unavailable");
    }
    // OpenSSL's parameter interface takes a writable buffer. Keep this
    // temporary copy in Core's allocator, which cleanses it on destruction.
    CKeyingMaterial input{seed};
    OSSL_PARAM params[]{
        OSSL_PARAM_construct_octet_string(OSSL_PKEY_PARAM_ML_DSA_SEED, input.data(), input.size()),
        OSSL_PARAM_construct_end(),
    };
    EVP_PKEY* raw{nullptr};
    const int result = EVP_PKEY_fromdata(ctx.get(), &raw, EVP_PKEY_KEYPAIR, params);
    Key key{raw, EVP_PKEY_free};
    if (result != 1 || !key) throw std::runtime_error("ML-DSA-65 key import failed");
    return key;
}

inline std::vector<unsigned char> ExportPublicKey(const EVP_PKEY* key)
{
    std::vector<unsigned char> pubkey(qbit::PUBKEY_SIZE);
    std::size_t size{pubkey.size()};
    if (EVP_PKEY_get_raw_public_key(key, pubkey.data(), &size) != 1 || size != pubkey.size()) {
        throw std::runtime_error("ML-DSA-65 public key export failed");
    }
    return pubkey;
}
} // namespace detail

[[nodiscard]] inline std::vector<unsigned char> PublicKey(const CKeyingMaterial& seed)
{
    return detail::ExportPublicKey(detail::FromSeed(seed).get());
}

[[nodiscard]] inline KeyPair Generate()
{
    detail::Context ctx{EVP_PKEY_CTX_new_from_name(nullptr, "ML-DSA-65", nullptr), EVP_PKEY_CTX_free};
    if (!ctx || EVP_PKEY_keygen_init(ctx.get()) != 1) {
        throw std::runtime_error("ML-DSA-65 key generation unavailable");
    }
    EVP_PKEY* raw{nullptr};
    const int result = EVP_PKEY_generate(ctx.get(), &raw);
    detail::Key key{raw, EVP_PKEY_free};
    if (result != 1 || !key) throw std::runtime_error("ML-DSA-65 key generation failed");

    KeyPair pair{CKeyingMaterial(SEED_SIZE), detail::ExportPublicKey(key.get())};
    std::size_t size{0};
    if (EVP_PKEY_get_octet_string_param(key.get(), OSSL_PKEY_PARAM_ML_DSA_SEED,
                                        pair.seed.data(), pair.seed.size(), &size) != 1 || size != SEED_SIZE) {
        throw std::runtime_error("ML-DSA-65 seed export failed");
    }
    // Only return a receiving key when the seed can restore the same address.
    if (PublicKey(pair.seed) != pair.pubkey) throw std::runtime_error("ML-DSA-65 seed recovery failed");
    return pair;
}

[[nodiscard]] inline std::vector<unsigned char> Sign(const CKeyingMaterial& seed, const uint256& digest)
{
    const auto key = detail::FromSeed(seed);
    // Match script/qbit.h exactly, including the terminating zero byte.
    static constexpr unsigned char DOMAIN[] = "Qbit/ML-DSA-65/v1";
    std::array<unsigned char, sizeof(DOMAIN) + 32> message;
    auto pos = std::copy_n(DOMAIN, sizeof(DOMAIN), message.begin());
    std::copy_n(digest.begin(), 32, pos);

    std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> ctx{EVP_MD_CTX_new(), EVP_MD_CTX_free};
    std::vector<unsigned char> signature(qbit::SIG_SIZE);
    std::size_t size{signature.size()};
    if (!ctx || EVP_DigestSignInit_ex(ctx.get(), nullptr, nullptr, nullptr, nullptr, key.get(), nullptr) != 1 ||
        EVP_DigestSign(ctx.get(), signature.data(), &size, message.data(), message.size()) != 1 ||
        size != signature.size()) {
        throw std::runtime_error("ML-DSA-65 signing failed");
    }
    if (!qbit::Verify(detail::ExportPublicKey(key.get()), signature, digest)) {
        throw std::runtime_error("ML-DSA-65 signature self-check failed");
    }
    return signature;
}
} // namespace wallet::qbit_keys

#endif // BITCOIN_WALLET_QBIT_KEYS_H
