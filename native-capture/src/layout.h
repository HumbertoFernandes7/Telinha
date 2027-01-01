// SPDX-License-Identifier: GPL-3.0-or-later
// Contas de tamanho: o quadro que sai e onde a imagem fica dentro dele.
#pragma once

#include <algorithm>
#include <cmath>

#include "common.h"

struct Size {
    UINT w = 0;
    UINT h = 0;
    bool operator==(const Size&) const = default;
};

inline UINT RoundUp(UINT n, UINT multiple) { return (n + multiple - 1) / multiple * multiple; }

/**
 * O quadro que sai: um tamanho so por qualidade, do comeco ao fim, seja qual for a janela ou o monitor. Foi a troca de tamanho
 * no ar que derrubou o H.265 no Discord (31/12/2026).
 */
inline Size OutputSize(UINT maxHeight) { return { maxHeight * 16 / 9, maxHeight }; }

struct Placement {
    UINT x = 0, y = 0;   // onde a imagem comeca no quadro (sempre par: a cor tem metade dos pontos)
    UINT w = 0, h = 0;
    bool scaled = false;
};

/**
 * A imagem no quadro: proporcional, centralizada, encostando em dois lados (encolhe ou amplia). Se ela cabe e falta menos de
 * 10% do quadro para encostar, fica ponto por ponto: ampliar tao pouco so borraria.
 */
inline Placement Place(Size source, Size canvas) {
    const bool fits = source.w <= canvas.w && source.h <= canvas.h;
    const bool almost = source.w * 10ull > canvas.w * 9ull || source.h * 10ull > canvas.h * 9ull;
    const double scale = fits && almost ? 1.0 : std::min(static_cast<double>(canvas.w) / source.w, static_cast<double>(canvas.h) / source.h);
    const auto scaled = [&](UINT side, UINT limit) { return std::clamp(static_cast<UINT>(std::lround(side * scale)), 1u, limit); };
    Placement p;
    p.w = scaled(source.w, canvas.w);
    p.h = scaled(source.h, canvas.h);
    p.x = (canvas.w - p.w) / 2 & ~1u;
    p.y = (canvas.h - p.h) / 2 & ~1u;
    p.scaled = p.w != source.w || p.h != source.h;
    return p;
}
