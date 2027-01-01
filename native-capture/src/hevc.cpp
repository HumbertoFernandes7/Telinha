// SPDX-License-Identifier: GPL-3.0-or-later
#include "hevc.h"

namespace {

constexpr int kFirstIrap = 16, kLastIrap = 23;   // tipos de NAL de quadro-chave
constexpr int kLastVcl = 31;                     // ate aqui e imagem; os de cabecalho vem antes
constexpr int kVps = 32, kPps = 34;

/** Comeco do proximo 00 00 01 a partir de `at`, ou `size`. */
size_t NextStart(const BYTE* data, size_t size, size_t at) {
    for (; at + 3 <= size; at++)
        if (data[at] == 0 && data[at + 1] == 0 && data[at + 2] == 1) return at;
    return size;
}

}  // namespace

const std::vector<BYTE>& ParameterSets::Inspect(const BYTE* data, size_t size, bool& key) {
    key = false;
    std::vector<BYTE> found;
    int kinds = 0;
    for (size_t at = NextStart(data, size, 0); at + 3 < size;) {
        const int type = (data[at + 3] >> 1) & 0x3F;
        if (type <= kLastVcl) {   // chegou na imagem: o resto do quadro nao interessa
            key = type >= kFirstIrap && type <= kLastIrap;
            break;
        }
        const size_t next = NextStart(data, size, at + 3);
        if (type >= kVps && type <= kPps) {
            kinds |= 1 << (type - kVps);
            found.push_back(0);
            found.insert(found.end(), data + at, data + next);
            while (next < size && !found.empty() && found.back() == 0) found.pop_back();   // zero que e do proximo inicio
        }
        at = next;
    }
    if (kinds == 7) saved_ = std::move(found);
    return key && kinds != 7 ? saved_ : none_;
}
