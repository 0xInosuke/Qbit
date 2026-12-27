// Copyright (c) 2026 The Qbit developers
// Distributed under the MIT software license, see the accompanying file COPYING.
// Experimental, isolated witness-v2 wallet. Never import real Bitcoin funds.
#include <addresstype.h>
#include <consensus/validation.h>
#include <core_io.h>
#include <interfaces/chain.h>
#include <key_io.h>
#include <policy/policy.h>
#include <rpc/util.h>
#include <script/descriptor.h>
#include <script/interpreter.h>
#include <script/signingprovider.h>
#include <util/strencodings.h>
#include <util/time.h>
#include <wallet/fees.h>
#include <wallet/qbit_keys.h>
#include <wallet/qbit_store.h>
#include <wallet/rpc/util.h>
#include <wallet/wallet.h>
#include <wallet/walletdb.h>

#include <algorithm>
#include <map>
#include <set>
#include <stdexcept>
#include <utility>
#include <vector>

namespace wallet {
namespace {

constexpr uint32_t RESERVE_BATCH{16};
constexpr uint32_t SLOT_LIMIT{10000}; // Local wallet resource limit, never a consensus parameter.

CScript Program(const uint256& id)
{
    return CScript{} << OP_2 << std::vector<unsigned char>(id.begin(), id.end());
}

bool IsQbit(const CScript& script)
{
    return script.size() == 34 && script[0] == OP_2 && script[1] == 32;
}

uint256 Commitment(const std::vector<unsigned char>& pubkey)
{
    uint256 id;
    CSHA256{}.Write(pubkey.data(), pubkey.size()).Finalize(id.data());
    return id;
}

CTxDestination Destination(const uint256& id)
{
    CTxDestination dest;
    if (!ExtractDestination(Program(id), dest)) throw std::runtime_error("Invalid Qbit program");
    return dest;
}

bool Eligible(const CWallet& wallet)
{
    return wallet.IsWalletFlagSet(WALLET_FLAG_DESCRIPTORS) &&
        wallet.IsWalletFlagSet(WALLET_FLAG_BLANK_WALLET) &&
        !wallet.IsWalletFlagSet(WALLET_FLAG_DISABLE_PRIVATE_KEYS | WALLET_FLAG_EXTERNAL_SIGNER) &&
        wallet.HasEncryptionKeys();
}

QbitPool ReadPool(CWallet& wallet, DatabaseBatch& db) EXCLUSIVE_LOCKS_REQUIRED(wallet.cs_wallet)
{
    QbitPool pool;
    if (!wallet.IsWalletFlagSet(WALLET_FLAG_QBIT)) {
        if (db.Exists(QBIT_POOL_KEY)) throw std::runtime_error("Missing Qbit wallet flag");
        return pool;
    }
    if (!Eligible(wallet) || !db.Read(QBIT_POOL_KEY, pool) || pool.slots.empty() ||
        pool.slots.size() > SLOT_LIMIT || pool.next > pool.slots.size()) {
        throw std::runtime_error("Missing or damaged Qbit key pool");
    }
    std::set<uint256> seen;
    for (const auto& slot : pool.slots) {
        if (slot.ciphertext.size() != 48 || !seen.insert(slot.program).second ||
            !wallet.IsMine(Program(slot.program))) {
            throw std::runtime_error("Inconsistent Qbit keys or descriptors");
        }
    }
    return pool;
}

QbitPool ReadPool(CWallet& wallet) EXCLUSIVE_LOCKS_REQUIRED(wallet.cs_wallet)
{
    if (!Eligible(wallet)) {
        throw JSONRPCError(RPC_WALLET_ERROR, "Use a dedicated, encrypted blank descriptor wallet with private keys enabled");
    }
    return ReadPool(wallet, *wallet.GetDatabase().MakeBatch());
}

qbit_keys::KeyPair Recover(const QbitSlot& slot, const CKeyingMaterial& master)
{
    qbit_keys::KeyPair pair;
    if (master.size() != WALLET_CRYPTO_KEY_SIZE ||
        !DecryptSecret(master, slot.ciphertext, slot.program, pair.seed) ||
        pair.seed.size() != qbit_keys::SEED_SIZE) throw std::runtime_error("Cannot decrypt Qbit key");
    pair.pubkey = qbit_keys::PublicKey(pair.seed);
    if (Commitment(pair.pubkey) != slot.program) throw std::runtime_error("Qbit key and descriptor disagree");
    return pair;
}

// Encrypt seeds using the unlocked wallet master key. The full commitment
// supplies a distinct IV for each independent seed. Save keys, descriptors and
// mandatory wallet flag in one SQLite transaction, before exposing an address.
void Refill(CWallet& wallet, QbitPool& pool) EXCLUSIVE_LOCKS_REQUIRED(wallet.cs_wallet)
{
    if (pool.slots.size() + RESERVE_BATCH > SLOT_LIMIT) {
        throw JSONRPCError(RPC_WALLET_KEYPOOL_RAN_OUT, "Qbit lab key pool limit reached");
    }
    std::map<uint256, WalletDescriptor> descriptors;
    wallet.WithEncryptionKey([&](const CKeyingMaterial& master) {
        if (master.size() != WALLET_CRYPTO_KEY_SIZE) throw std::runtime_error("Wallet must be unlocked");
        for (uint32_t i = 0; i < RESERVE_BATCH; ++i) {
            auto pair = qbit_keys::Generate();
            QbitSlot slot{Commitment(pair.pubkey), {}};
            if (!EncryptSecret(master, pair.seed, slot.program, slot.ciphertext) ||
                Recover(slot, master).pubkey != pair.pubkey) throw std::runtime_error("Qbit encryption failed");
            const CScript script{Program(slot.program)};
            FlatSigningProvider keys;
            std::string error;
            auto parsed = Parse("raw(" + HexStr(script) + ")", keys, error, /*require_checksum=*/false);
            if (parsed.size() != 1) throw std::runtime_error("Cannot construct Qbit descriptor");
            const uint256 id{CompatDescriptorHash(*parsed.front())};
            if (wallet.GetScriptPubKeyMan(id) || !descriptors.try_emplace(id, std::move(parsed.front()), GetTime(), 0, 1, 0).second) {
                throw std::runtime_error("Duplicate Qbit descriptor");
            }
            pool.slots.push_back(std::move(slot));
        }
        return true;
    });
    const uint64_t flags = wallet.GetWalletFlags() | WALLET_FLAG_QBIT;
    if (!RunWithinTxn(wallet.GetDatabase(), "store Qbit keys", [&](WalletBatch& batch) {
        if (!batch.WriteWalletFlags(flags) || !batch.WriteQbitPool(pool)) return false;
        for (const auto& [id, desc] : descriptors) if (!batch.WriteDescriptor(id, desc)) return false;
        return true;
    })) throw JSONRPCError(RPC_WALLET_ERROR, "Unable to save Qbit keys");
    if (!wallet.LoadWalletFlags(flags)) throw std::runtime_error("Invalid Qbit wallet flags");
    for (auto& [id, desc] : descriptors) wallet.LoadDescriptorScriptPubKeyMan(id, desc, {}, {});
    wallet.RefreshAllTXOs();
    wallet.MarkDirty();
}

// A restored backup can have an old cursor. Skip keys already seen in
// transactions, including spent outputs and change, before issuing another.
void SkipUsed(CWallet& wallet, QbitPool& pool) EXCLUSIVE_LOCKS_REQUIRED(wallet.cs_wallet)
{
    std::set<CScript> used;
    for (const auto& [_, txo] : wallet.GetTXOs()) used.insert(txo.GetTxOut().scriptPubKey);
    while (pool.next < pool.slots.size()) {
        const auto& id = pool.slots[pool.next].program;
        if (!used.contains(Program(id)) && !wallet.FindAddressBookEntry(Destination(id), true)) break;
        ++pool.next;
    }
}

uint256 Reserve(CWallet& wallet, QbitPool& pool) EXCLUSIVE_LOCKS_REQUIRED(wallet.cs_wallet)
{
    SkipUsed(wallet, pool);
    if (pool.next == pool.slots.size()) Refill(wallet, pool);
    const auto id = pool.slots.at(pool.next++).program;
    if (!wallet.IsMine(Program(id)) || !WalletBatch(wallet.GetDatabase()).WriteQbitPool(pool)) {
        throw JSONRPCError(RPC_WALLET_ERROR, "Could not reserve a Qbit address");
    }
    return id;
}

struct Coin {
    COutPoint outpoint;
    CTxOut output;
    uint32_t slot;
};

struct Inventory {
    CAmount spendable{0}, immature{0}, pending{0}, locked{0};
    std::vector<Coin> coins;
};

Inventory Collect(CWallet& wallet, const QbitPool& pool) EXCLUSIVE_LOCKS_REQUIRED(wallet.cs_wallet)
{
    Inventory result;
    std::map<CScript, uint32_t> slots;
    for (uint32_t i = 0; i < pool.slots.size(); ++i) slots.emplace(Program(pool.slots[i].program), i);
    for (const auto& [point, txo] : wallet.GetTXOs()) {
        const auto& coin = txo.GetTxOut();
        const auto slot = slots.find(coin.scriptPubKey);
        if (slot == slots.end() || wallet.IsSpent(point)) continue;
        const auto& parent = txo.GetWalletTx();
        const int depth = wallet.GetTxDepthInMainChain(parent);
        if (depth < 1) {
            if (parent.InMempool()) result.pending += coin.nValue;
            continue;
        }
        if (wallet.IsTxImmatureCoinBase(parent)) result.immature += coin.nValue;
        else if (wallet.IsLockedCoin(point) ||
                 (wallet.IsWalletFlagSet(WALLET_FLAG_AVOID_REUSE) && wallet.IsSpentKey(coin.scriptPubKey))) {
            result.locked += coin.nValue;
        } else {
            result.spendable += coin.nValue;
            result.coins.push_back(Coin{point, coin, slot->second});
        }
    }
    std::sort(result.coins.begin(), result.coins.end(), [](const Coin& a, const Coin& b) {
        if (a.output.nValue != b.output.nValue) return a.output.nValue > b.output.nValue;
        return a.outpoint < b.outpoint;
    });
    return result;
}

// ML-DSA-65 has fixed-length signatures. Use Core serialization with a
// size-equivalent witness, then check the real signed vsize before submission.
void Sign(CWallet& wallet, const QbitPool& pool, CMutableTransaction& tx,
          const std::vector<Coin>& selected) EXCLUSIVE_LOCKS_REQUIRED(wallet.cs_wallet)
{
    std::vector<CTxOut> spent;
    for (const auto& coin : selected) spent.push_back(coin.output);
    PrecomputedTransactionData data;
    data.Init(tx, std::move(spent), /*force=*/true);
    wallet.WithEncryptionKey([&](const CKeyingMaterial& master) {
        for (uint32_t i = 0; i < tx.vin.size(); ++i) {
            const auto& slot = pool.slots.at(selected.at(i).slot);
            auto pair = Recover(slot, master);
            ScriptExecutionData exec;
            exec.m_annex_init = true;
            exec.m_annex_present = false;
            uint256 digest;
            if (!SignatureHashSchnorr(digest, exec, tx, i, SIGHASH_DEFAULT, SigVersion::TAPROOT,
                                      data, MissingDataBehavior::FAIL)) {
                throw std::runtime_error("Cannot compute Qbit signature hash");
            }
            tx.vin[i].scriptWitness.stack = {qbit_keys::Sign(pair.seed, digest), std::move(pair.pubkey)};
        }
        return true;
    });
}

UniValue Send(CWallet& wallet, const JSONRPCRequest& request)
{
    const auto dest = DecodeDestination(request.params[0].get_str());
    if (!IsValidDestination(dest)) throw JSONRPCError(RPC_INVALID_ADDRESS_OR_KEY, "Invalid Qbit destination");
    const auto script = GetScriptForDestination(dest);
    if (!IsQbit(script)) {
        throw JSONRPCError(RPC_INVALID_ADDRESS_OR_KEY, "Expected a Qbit witness-v2 address");
    }
    const CAmount amount = AmountFromValue(request.params[1]);
    const int rate = request.params[2].getInt<int>();
    const bool preview = !request.params[3].isNull() && request.params[3].get_bool();
    const CTxOut pay{amount, script};
    const auto dust_rate = wallet.chain().relayDustFee();
    if (amount <= 0 || IsDust(pay, dust_rate)) throw JSONRPCError(RPC_INVALID_PARAMETER, "Payment is zero or dust");
    if (rate <= 0 || CFeeRate(rate, 1) < wallet.chain().mempoolMinFee() ||
        CFeeRate(rate, 1) < GetRequiredFeeRate(wallet)) {
        throw JSONRPCError(RPC_INVALID_PARAMETER, "Fee rate must be a positive integer meeting local relay policy");
    }
    wallet.BlockUntilSyncedToCurrentChain();
    LOCK(wallet.cs_wallet);
    auto pool = ReadPool(wallet);
    EnsureWalletIsUnlocked(wallet);
    const auto funds = Collect(wallet, pool);
    if (amount > funds.spendable) throw JSONRPCError(RPC_WALLET_INSUFFICIENT_FUNDS, "Insufficient confirmed Qbit funds");

    std::vector<Coin> selected;
    CMutableTransaction tx;
    tx.version = 2;
    tx.vout.push_back(pay);
    CAmount total{0}, fee{0}, change{0};
    int64_t vsize{0};
    // 41 stripped bytes per input, one witness count and two CompactSize lengths.
    constexpr auto input_weight = 41 * WITNESS_SCALE_FACTOR + 1 + 3 + qbit::SIG_SIZE + 3 + qbit::PUBKEY_SIZE;
    const CAmount cost = rate * GetVirtualTransactionSize(input_weight, 0, 0);
    for (const auto& coin : funds.coins) {
        if (coin.output.nValue <= cost) break;
        selected.push_back(coin);
        total += coin.output.nValue;
        auto& input = tx.vin.emplace_back(coin.outpoint, CScript{}, 0xfffffffdU);
        input.scriptWitness.stack = {std::vector<unsigned char>(qbit::SIG_SIZE), std::vector<unsigned char>(qbit::PUBKEY_SIZE)};
        const CTransaction exact{tx};
        if (GetTransactionWeight(exact) > MAX_STANDARD_TX_WEIGHT) {
            throw JSONRPCError(RPC_WALLET_ERROR, "Payment would exceed standard transaction weight");
        }
        const auto single_size = GetVirtualTransactionSize(exact);
        if (total < amount + rate * single_size) continue;

        // The temporary script has the same size as a fresh change address.
        tx.vout.emplace_back(0, Program(uint256{}));
        const auto two_size = GetVirtualTransactionSize(CTransaction{tx});
        const CAmount remainder = total - amount - rate * two_size;
        if (remainder >= GetDustThreshold(tx.vout.back(), dust_rate) && remainder > 0) {
            change = remainder;
            fee = rate * two_size;
            vsize = two_size;
        } else {
            tx.vout.pop_back();
            fee = total - amount;
            vsize = single_size;
        }
        break;
    }
    if (!vsize) throw JSONRPCError(RPC_WALLET_INSUFFICIENT_FUNDS, "Insufficient Qbit funds including the fee");
    if (fee > wallet.m_default_max_tx_fee) throw JSONRPCError(RPC_WALLET_ERROR, "Fee exceeds wallet maximum");
    if (change) {
        if (GetTransactionWeight(CTransaction{tx}) > MAX_STANDARD_TX_WEIGHT) {
            throw JSONRPCError(RPC_WALLET_ERROR, "Change would exceed standard transaction weight");
        }
        SkipUsed(wallet, pool);
        // A preview never writes keys, moves the cursor or commits a transaction.
        if (preview && pool.next == pool.slots.size()) {
            tx.vout.back() = CTxOut{change, Program(Commitment(qbit_keys::Generate().pubkey))};
        } else {
            const uint256 id = preview ? pool.slots.at(pool.next).program : Reserve(wallet, pool);
            tx.vout.back() = CTxOut{change, Program(id)};
        }
    }

    Sign(wallet, pool, tx, selected);
    const CTransactionRef result = MakeTransactionRef(std::move(tx));
    if (total - result->GetValueOut() != fee || GetVirtualTransactionSize(*result) != vsize) {
        throw JSONRPCError(RPC_WALLET_ERROR, "Signed payment size or fee mismatch");
    }
    if (!preview) {
        if (!wallet.GetBroadcastTransactions()) throw JSONRPCError(RPC_WALLET_ERROR, "Wallet submission is disabled");
        wallet.CommitTransaction(result);
        if (!wallet.mapWallet.at(result->GetHash()).InMempool()) {
            throw JSONRPCError(RPC_WALLET_ERROR, "Transaction saved but not in the mempool. Check wallet history before retrying");
        }
    }
    UniValue reply{UniValue::VOBJ};
    reply.pushKV("txid", result->GetHash().ToString());
    reply.pushKV("fee", ValueFromAmount(fee));
    reply.pushKV("change", ValueFromAmount(change));
    reply.pushKV("vsize", vsize);
    reply.pushKV("inputs", static_cast<int>(selected.size()));
    reply.pushKV("sent", !preview);
    return reply;
}
} // namespace

bool CheckQbitPool(CWallet& wallet, DatabaseBatch& batch)
{
    LOCK(wallet.cs_wallet);
    ReadPool(wallet, batch);
    return true;
}

bool CheckQbitMaster(CWallet& wallet, const CKeyingMaterial& master)
{
    LOCK(wallet.cs_wallet);
    if (!wallet.IsWalletFlagSet(WALLET_FLAG_QBIT)) return true;
    try {
        const auto pool = ReadPool(wallet);
        for (const auto& slot : pool.slots) Recover(slot, master);
        return true;
    } catch (const std::exception&) {
        return false;
    }
}

RPCMethod getnewqbitaddress()
{
    return RPCMethod{
        "getnewqbitaddress",
        "Reserve a fresh native ML-DSA-65 address in an unlocked, encrypted blank wallet. Back up the wallet after adding keys.",
        {{"label", RPCArg::Type::STR, RPCArg::Default{""}, "Receiving label"}},
        RPCResult{RPCResult::Type::STR, "address", "Private regression address"},
        RPCExamples{""},
        [](const RPCMethod&, const JSONRPCRequest& request) -> UniValue {
            const auto wallet = GetWalletForJSONRPCRequest(request);
            if (!wallet) return UniValue::VNULL;
            const std::string label = LabelFromValue(request.params[0]);
            wallet->BlockUntilSyncedToCurrentChain();
            LOCK(wallet->cs_wallet);
            auto pool = ReadPool(*wallet);
            EnsureWalletIsUnlocked(*wallet);
            const auto dest = Destination(Reserve(*wallet, pool));
            if (!wallet->SetAddressBook(dest, label, AddressPurpose::RECEIVE)) {
                throw JSONRPCError(RPC_WALLET_ERROR, "Unable to write receiving label");
            }
            return EncodeDestination(dest);
        },
    };
}

RPCMethod getqbitbalance()
{
    return RPCMethod{
        "getqbitbalance",
        "Show unspent Qbit key-path outputs by wallet state. Amounts are in whole test coins.",
        {},
        RPCResult{RPCResult::Type::OBJ, "", "", {
            {RPCResult::Type::STR_AMOUNT, "spendable", "Confirmed, mature and available"},
            {RPCResult::Type::STR_AMOUNT, "immature", "Coinbase rewards still maturing"},
            {RPCResult::Type::STR_AMOUNT, "unconfirmed", "Unspent outputs in the mempool"},
            {RPCResult::Type::STR_AMOUNT, "locked", "Frozen or excluded by avoid-reuse policy"},
            {RPCResult::Type::NUM, "reserve", "Remaining pre-generated keys, including change keys"},
            {RPCResult::Type::BOOL, "wallet_locked", "Wallet signing key is locked"},
        }},
        RPCExamples{""},
        [](const RPCMethod&, const JSONRPCRequest& request) -> UniValue {
            const auto wallet = GetWalletForJSONRPCRequest(request);
            if (!wallet) return UniValue::VNULL;
            wallet->BlockUntilSyncedToCurrentChain();
            LOCK(wallet->cs_wallet);
            auto pool = ReadPool(*wallet);
            const auto funds = Collect(*wallet, pool);
            SkipUsed(*wallet, pool);
            UniValue reply{UniValue::VOBJ};
            reply.pushKV("spendable", ValueFromAmount(funds.spendable));
            reply.pushKV("immature", ValueFromAmount(funds.immature));
            reply.pushKV("unconfirmed", ValueFromAmount(funds.pending));
            reply.pushKV("locked", ValueFromAmount(funds.locked));
            reply.pushKV("reserve", static_cast<int>(pool.slots.size() - pool.next));
            reply.pushKV("wallet_locked", wallet->IsLocked());
            return reply;
        },
    };
}

RPCMethod sendqbit()
{
    return RPCMethod{
        "sendqbit",
        "Sign a payment from confirmed native Qbit outputs and submit it to the isolated node unless dry_run is true.",
        {
            {"address", RPCArg::Type::STR, RPCArg::Optional::NO, "Qbit witness-v2 destination"},
            {"amount", RPCArg::Type::AMOUNT, RPCArg::Optional::NO, "Amount in test coins"},
            {"fee_rate", RPCArg::Type::NUM, RPCArg::Optional::NO, "Positive integer satoshis per virtual byte"},
            {"dry_run", RPCArg::Type::BOOL, RPCArg::Default{false}, "Preview without moving funds or reserving keys"},
        },
        RPCResult{RPCResult::Type::OBJ, "", "", {
            {RPCResult::Type::STR_HEX, "txid", "Transaction ID. A preview may change before sending"},
            {RPCResult::Type::STR_AMOUNT, "fee", "Total fee"},
            {RPCResult::Type::STR_AMOUNT, "change", "Amount returned to this wallet"},
            {RPCResult::Type::NUM, "vsize", "Signed virtual bytes"},
            {RPCResult::Type::NUM, "inputs", "Number of confirmed inputs"},
            {RPCResult::Type::BOOL, "sent", "Accepted into the local mempool"},
        }},
        RPCExamples{""},
        [](const RPCMethod&, const JSONRPCRequest& request) -> UniValue {
            const auto wallet = GetWalletForJSONRPCRequest(request);
            if (!wallet) return UniValue::VNULL;
            return Send(*wallet, request);
        },
    };
}
} // namespace wallet
