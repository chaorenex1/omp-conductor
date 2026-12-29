#pragma once

/*
  Based on puff.c in zlib 1.3.1 (https://github.com/madler/zlib/tree/v1.3.1/contrib/puff).
  Altered C++ adaptation: bounded output, exceptions instead of longjmp, and a
  checked zlib wrapper for raw loose Git objects.

  Copyright (C) 2002-2013 Mark Adler, all rights reserved
  version 2.3, 21 Jan 2013

  This software is provided 'as-is', without any express or implied
  warranty.  In no event will the author be held liable for any damages
  arising from the use of this software.

  Permission is granted to anyone to use this software for any purpose,
  including commercial applications, and to alter it and redistribute it
  freely, subject to the following restrictions:

  1. The origin of this software must not be misrepresented; you must not
     claim that you wrote the original software. If you use this software
     in a product, an acknowledgment in the product documentation would be
     appreciated but is not required.
  2. Altered source versions must be plainly marked as such, and must not be
     misrepresented as being the original software.
  3. This notice may not be removed or altered from any source distribution.

  Mark Adler    madler@alumni.caltech.edu
*/

namespace workspace::detail {

class RetainedInflate {
    static constexpr int maxBits = 15;
    const unsigned char* input_;
    const unsigned char* const end_;
    unsigned char* const output_;
    const size_t capacity_, window_;
    size_t written_ = 0;
    unsigned available_ = 0, buffer_ = 0;
    std::string_view digest_;

    [[noreturn]] void invalid() const {
        fail(Code::corrupt, "invalid zlib stream in retained Git object: " + std::string(digest_));
    }

    unsigned bits(unsigned count) {
        while (available_ < count) {
            if (input_ == end_) invalid();
            buffer_ |= unsigned(*input_++) << available_;
            available_ += 8;
        }
        const auto value = buffer_ & ((1u << count) - 1);
        buffer_ >>= count;
        available_ -= count;
        return value;
    }

    template<size_t N>
    struct Huffman {
        int count[maxBits + 1] = {};
        uint16_t symbol[N];

        int construct(const unsigned char* lengths, size_t size) {
            for (size_t i = 0; i < size; ++i) ++count[lengths[i]];
            if (count[0] == static_cast<int>(size)) return 0;
            int left = 1;
            for (int length = 1; length <= maxBits; ++length) {
                left = (left << 1) - count[length];
                if (left < 0) return left;
            }
            int offsets[maxBits + 1];
            offsets[1] = 0;
            for (int length = 1; length < maxBits; ++length)
                offsets[length + 1] = offsets[length] + count[length];
            for (size_t i = 0; i < size; ++i) {
                if (lengths[i]) symbol[offsets[lengths[i]]++] = static_cast<uint16_t>(i);
            }
            return left;
        }
    };

    template<size_t N>
    unsigned decode(const Huffman<N>& tree) {
        int code = 0, first = 0, index = 0;
        // Read a byte at a time without looking into the zlib trailer.
        for (int length = 1; length <= maxBits;) {
            if (!available_) {
                if (input_ == end_) invalid();
                buffer_ = *input_++;
                available_ = 8;
            }
            do {
                code |= int(buffer_ & 1);
                buffer_ >>= 1;
                --available_;
                const auto count = tree.count[length++];
                if (code < first + count) return tree.symbol[index + code - first];
                index += count;
                first = (first + count) << 1;
                code <<= 1;
            } while (available_ && length <= maxBits);
        }
        invalid();
    }

    void stored() {
        available_ = buffer_ = 0;
        const auto length = bits(16);
        if (bits(16) != (length ^ 0xffffu) || size_t(end_ - input_) < length || capacity_ - written_ < length)
            invalid();
        std::memcpy(output_ + written_, input_, length);
        written_ += length;
        input_ += length;
    }

    void codes(const Huffman<288>& literals, const Huffman<30>& distances) {
        static constexpr unsigned lengths[] = {
            3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
            35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258};
        static constexpr unsigned distancesBase[] = {
            1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
            257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577};
        for (;;) {
            auto symbol = decode(literals);
            if (symbol < 256) {
                if (written_ == capacity_) invalid();
                output_[written_++] = static_cast<unsigned char>(symbol);
                continue;
            }
            if (symbol == 256) return;
            symbol -= 257;
            if (symbol >= std::size(lengths)) invalid();
            auto length = lengths[symbol] + bits(symbol < 8 || symbol == 28 ? 0 : (symbol - 4) / 4);
            symbol = decode(distances);
            const auto distance = distancesBase[symbol] + bits(symbol < 4 ? 0 : (symbol - 2) / 2);
            if (distance > written_ || distance > window_ || length > capacity_ - written_) invalid();
            // A backreference may overlap its output and repeat bytes just copied.
            while (length--) {
                output_[written_] = output_[written_ - distance];
                ++written_;
            }
        }
    }

    void fixed() {
        struct Fixed {
            Huffman<288> literals;
            Huffman<30> distances;
            Fixed() {
                unsigned char lengths[288];
                std::fill(lengths, lengths + 144, 8);
                std::fill(lengths + 144, lengths + 256, 9);
                std::fill(lengths + 256, lengths + 280, 7);
                std::fill(lengths + 280, lengths + 288, 8);
                literals.construct(lengths, 288);
                std::fill(lengths, lengths + 30, 5);
                distances.construct(lengths, 30); // The final two fixed distance codes are invalid.
            }
        };
        static const Fixed trees;
        codes(trees.literals, trees.distances);
    }

    void dynamic() {
        static constexpr unsigned order[] = {16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15};
        const auto literalCount = bits(5) + 257, distanceCount = bits(5) + 1, lengthCount = bits(4) + 4;
        if (literalCount > 286 || distanceCount > 30) invalid();
        unsigned char lengthCodes[19] = {};
        for (unsigned i = 0; i < lengthCount; ++i) lengthCodes[order[i]] = static_cast<unsigned char>(bits(3));
        Huffman<19> lengthsTree;
        if (lengthsTree.construct(lengthCodes, 19) != 0) invalid();
        unsigned char lengths[286 + 30];
        for (unsigned i = 0, total = literalCount + distanceCount; i < total;) {
            const auto symbol = decode(lengthsTree);
            if (symbol < 16) {
                lengths[i++] = static_cast<unsigned char>(symbol);
                continue;
            }
            if (symbol == 16 && !i) invalid();
            const auto value = symbol == 16 ? lengths[i - 1] : 0;
            const auto repeat = symbol == 16 ? 3 + bits(2) : symbol == 17 ? 3 + bits(3) : 11 + bits(7);
            if (repeat > total - i) invalid();
            std::fill_n(lengths + i, repeat, static_cast<unsigned char>(value));
            i += repeat;
        }
        Huffman<288> literals;
        Huffman<30> distances;
        const auto litLeft = literals.construct(lengths, literalCount);
        const auto distLeft = distances.construct(lengths + literalCount, distanceCount);
        // Incomplete trees can only have a single one-bit code. An empty
        // distance tree is valid in a block that has no backreferences.
        if (!lengths[256] || litLeft < 0 || distLeft < 0 ||
            (litLeft && literalCount != static_cast<unsigned>(literals.count[0] + literals.count[1])) ||
            (distLeft && distanceCount != static_cast<unsigned>(distances.count[0] + distances.count[1]))) invalid();
        codes(literals, distances);
    }

    void run() {
        bool end;
        do {
            end = bits(1) != 0;
            switch (bits(2)) {
                case 0: stored(); break;
                case 1: fixed(); break;
                case 2: dynamic(); break;
                default: invalid();
            }
        } while (!end);
        if (input_ != end_ || written_ != capacity_) invalid();
    }

    RetainedInflate(const unsigned char* input, const unsigned char* end, unsigned char* output,
                    size_t size, size_t window, std::string_view digest)
        : input_(input), end_(end), output_(output), capacity_(size), window_(window), digest_(digest) {}

public:
    static void zlib(const unsigned char* input, size_t length, unsigned char* output, size_t size,
                     std::string_view digest) {
        if (length < 6 || (input[0] & 15) != 8 || (input[0] >> 4) > 7 ||
            (input[1] & 32) || (unsigned(input[0]) * 256 + input[1]) % 31)
            fail(Code::corrupt, "invalid zlib header in retained Git object: " + std::string(digest));
        const auto* trailer = input + length - 4;
        RetainedInflate reader(input + 2, trailer, output, size, size_t(256) << (input[0] >> 4), digest);
        reader.run();
        uint32_t a = 1, b = 0;
        while (size) {
            // At most 5552 bytes before reducing to keep both sums in 32 bits.
            auto count = std::min<size_t>(size, 5552);
            size -= count;
            while (count--) { a += *output++; b += a; }
            a %= 65521;
            b %= 65521;
        }
        const auto checksum = uint32_t(trailer[0]) << 24 | uint32_t(trailer[1]) << 16 |
            uint32_t(trailer[2]) << 8 | uint32_t(trailer[3]);
        if ((b << 16 | a) != checksum) reader.invalid();
    }
};

} // namespace workspace::detail
