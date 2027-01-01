// SPDX-License-Identifier: GPL-3.0-or-later
// O minimo de leitura do H.265: saber se o quadro e chave e garantir VPS/SPS/PPS na frente dele, senao quem entra no meio
// da live nao consegue abrir o video.
#pragma once

#include <cstddef>
#include <vector>

#include "common.h"

/** Comeco do proximo 00 00 01 a partir de `at`, ou `size`. */
size_t NextStart(const BYTE* data, size_t size, size_t at);

class ParameterSets {
public:
    /** Olha um quadro. `key` = quadro-chave. Devolve o que mandar ANTES dele (vazio quase sempre: ele ja traz tudo). */
    const std::vector<BYTE>& Inspect(const BYTE* data, size_t size, bool& key);

private:
    std::vector<BYTE> saved_;
    std::vector<BYTE> none_;
};
