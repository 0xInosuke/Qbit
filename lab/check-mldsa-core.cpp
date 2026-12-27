// Offline check of public witness data using the node's actual validation helpers.
#include "../core/qbit.h"

#include <algorithm>
#include <array>
#include <charconv>
#include <iostream>
#include <span>
#include <string_view>

namespace {
bool Decode(std::string_view hex, std::span<unsigned char> bytes)
{
    if (hex.size() != 2 * bytes.size()) return false;
    for (auto& byte : bytes) {
        const auto end = hex.data() + 2;
        const auto [next, error] = std::from_chars(hex.data(), end, byte, 16);
        if (error != std::errc{} || next != end) return false;
        hex.remove_prefix(2);
    }
    return true;
}

bool VerifyRow(std::string_view row)
{
    // TSV: id, raw key, witness program, BIP341 digest, signature.
    std::array<std::string_view, 5> fields;
    for (size_t i = 0; i < fields.size() - 1; ++i) {
        const auto tab = row.find('\t');
        if (tab == row.npos) return false;
        fields[i] = row.substr(0, tab);
        row.remove_prefix(tab + 1);
    }
    fields.back() = row;
    const auto id = fields.front();
    if (id.empty() || !std::ranges::all_of(id, [](char c) { return c >= '!' && c <= '~'; })) return false;

    std::array<unsigned char, qbit::PUBKEY_SIZE> key;
    std::array<unsigned char, qbit::PROGRAM_SIZE> program;
    std::array<unsigned char, qbit::SIG_SIZE> signature;
    // Read the digest in its original byte order, without display-hex reversal.
    uint256 digest;
    return Decode(fields[1], key) && Decode(fields[2], program) &&
           Decode(fields[3], digest) && Decode(fields[4], signature) &&
           qbit::MatchKey(key, program) && qbit::Verify(key, signature, digest);
}
} // namespace

int main()
{
    std::array<char, 16384> line;
    size_t count{0};
    while (std::cin.getline(line.data(), line.size())) {
        const auto length = std::cin.gcount() - (std::cin.eof() ? 0 : 1);
        if (!VerifyRow({line.data(), static_cast<size_t>(length)})) {
            std::cerr << "Invalid witness at row " << count + 1 << '\n';
            return 1;
        }
        ++count;
    }
    if (!count || !std::cin.eof() || std::cin.bad()) {
        std::cerr << "Expected complete witness rows\n";
        return 1;
    }
    std::cout << "verified=" << count << '\n';
}
