// Copyright (c) 2026 The Qbit developers
// Distributed under the MIT software license, see the accompanying file COPYING.
#include <chain.h>
#include <consensus/consensus.h>
#include <kernel/chainparams.h>
#include <pow.h>
#include <validation.h>
#include <util/translation.h>

#include <iostream>
#include <stdexcept>
#include <string_view>
#include <vector>

const TranslateFn G_TRANSLATION_FUN{nullptr};

static void Check(bool condition, const char* rule)
{
    if (!condition) throw std::runtime_error(rule);
}

int main(int argc, char** argv)
{
    if (argc != 2) return 2;
    const std::string_view mode{argv[1]};
    const bool lab{mode == "lab"};
    Check(lab || mode == "reference", "Pass lab or reference");
    const auto mainnet = CChainParams::Main();
    const auto qbit = CChainParams::RegTest();
    const auto& btc = mainnet->GetConsensus();
    const auto& q = qbit->GetConsensus();
    static_assert(COIN == 100'000'000 && MAX_MONEY == 21'000'000 * COIN);
    static_assert(COINBASE_MATURITY == 100 && MAX_BLOCK_WEIGHT == 4'000'000);
    static_assert(MAX_BLOCK_SIGOPS_COST == 80'000 && WITNESS_SCALE_FACTOR == 4);
    Check(q.nSubsidyHalvingInterval == 210'000 && q.nSubsidyHalvingInterval == btc.nSubsidyHalvingInterval, "Halving interval");
    Check(q.nPowTargetSpacing == 600 && q.nPowTargetSpacing == btc.nPowTargetSpacing, "Block spacing");
    Check(q.DifficultyAdjustmentInterval() == 2016 && q.nPowTargetTimespan == btc.nPowTargetTimespan, "Target timespan");
    Check(!q.fPowNoRetargeting && !q.fPowAllowMinDifficultyBlocks && !q.enforce_BIP94, "Retarget flags");
    Check((q.powLimit == btc.powLimit) == !lab, "PoW profile");
    Check((q.hashGenesisBlock == btc.hashGenesisBlock) == !lab, "Genesis profile");
    const auto& genesis = qbit->GenesisBlock();
    const uint32_t start = lab ? 0x207fffff : 0x1d00ffff;
    const uint32_t quarter = lab ? 0x201fffff : 0x1c3fffc0;
    Check(genesis.nBits == start && CheckProofOfWork(genesis.GetHash(), start, q), "Genesis work");
    CAmount nominal{0};
    for (int h = 0; h < 14'000'000; ++h) {
        const auto subsidy = GetBlockSubsidy(h, q);
        const int era = h / 210'000;
        const auto expected = era >= 33 ? 0 : (50 * COIN) >> era;
        Check(subsidy == expected && subsidy == GetBlockSubsidy(h, btc), "Subsidy");
        nominal += subsidy;
    }
    Check(nominal == 2'099'999'997'690'000, "Nominal subsidy including genesis");

    // Use the actual Core header-selection and transition functions.
    std::vector<CBlockIndex> blocks(2016);
    for (int i = 0; i < 2016; ++i) {
        auto& b = blocks[i];
        b.nHeight = i;
        b.pprev = i ? &blocks[i - 1] : nullptr;
        b.nBits = start;
        b.nTime = genesis.nTime + i;
    }
    Check(GetNextWorkRequired(&blocks[2014], nullptr, q) == start, "No early retarget");
    auto& last = blocks.back();
    Check(GetNextWorkRequired(&last, nullptr, q) == quarter, "Quarter clamp");
    Check(PermittedDifficultyTransition(q, 2016, start, quarter), "Permitted transition");
    Check(!PermittedDifficultyTransition(q, 2015, start, quarter), "Early transition");
    Check(!PermittedDifficultyTransition(q, 2016, start, quarter - 1), "Excessive adjustment");
    last.nTime = genesis.nTime + q.nPowTargetTimespan;
    Check(GetNextWorkRequired(&last, nullptr, q) == start, "Unchanged target");
    last.nTime = genesis.nTime + 5 * q.nPowTargetTimespan;
    Check(GetNextWorkRequired(&last, nullptr, q) == start, "PoW limit cap");
    last.nBits = quarter;
    const auto relaxed = GetNextWorkRequired(&last, nullptr, q);
    Check(relaxed == (lab ? 0x207ffffcU : start), "Fourfold clamp with compact rounding");
    Check(PermittedDifficultyTransition(q, 2016, quarter, relaxed), "Relaxed transition");
    std::cout << "PASS " << mode << " | native subsidy comparison at heights 0 to 13999999"
              << " | total including genesis " << nominal << " satoshis"
              << " | genesis PoW, 2016-block boundary, upper and lower clamps, compact rounding\n";
}
