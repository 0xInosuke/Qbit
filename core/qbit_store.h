// Copyright (c) 2026 The Qbit developers
// Distributed under the MIT software license, see the accompanying file COPYING.
#ifndef BITCOIN_WALLET_QBIT_STORE_H
#define BITCOIN_WALLET_QBIT_STORE_H

#include <serialize.h>
#include <uint256.h>
#include <wallet/crypter.h>

#include <cstdint>
#include <string>
#include <vector>

namespace wallet {
class CWallet;
class DatabaseBatch;

inline const std::string QBIT_POOL_KEY{"qbit_pool_v1"};

struct QbitSlot {
    uint256 program;
    std::vector<unsigned char> ciphertext;
    SERIALIZE_METHODS(QbitSlot, obj) { READWRITE(obj.program, obj.ciphertext); }
};

struct QbitPool {
    uint32_t next{0};
    std::vector<QbitSlot> slots;
    SERIALIZE_METHODS(QbitPool, obj) { READWRITE(obj.next, obj.slots); }
};

bool CheckQbitPool(CWallet& wallet, DatabaseBatch& batch);
bool CheckQbitMaster(CWallet& wallet, const CKeyingMaterial& master);
} // namespace wallet
#endif
