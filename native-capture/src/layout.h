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

/** Menor quadro que sai: abaixo disso ha codificador de placa que recusa. */
constexpr UINT kMinOutW = 256;
constexpr UINT kMinOutH = 144;

inline UINT RoundUp(UINT n, UINT multiple) { return (n + multiple - 1) / multiple * multiple; }

/** Quanto a fonte encolhe para caber em `box` (nunca amplia: ampliar e trabalho de quem assiste). */
inline double FitScale(Size source, Size box) {
    return std::min({ 1.0, static_cast<double>(box.w) / source.w, static_cast<double>(box.h) / source.h });
}

inline UINT Scaled(UINT side, double scale) { return std::max(1u, static_cast<UINT>(std::lround(side * scale))); }

/**
 * Tamanho do quadro codificado: a fonte proporcional dentro de 16:9 com `maxHeight` de altura, arredondada PARA CIMA em
 * multiplo de 8 (o menor bloco do H.265). A sobra vira barra preta: assim a janela que ja cabe sai ponto por ponto, sem borrar.
 */
inline Size OutputSize(Size source, UINT maxHeight) {
    const Size box = { maxHeight * 16 / 9, maxHeight };
    const double scale = FitScale(source, box);
    return { std::max(RoundUp(Scaled(source.w, scale), 8), kMinOutW), std::max(RoundUp(Scaled(source.h, scale), 8), kMinOutH) };
}

struct Placement {
    UINT x = 0, y = 0;   // onde a imagem comeca no quadro (sempre par: a cor tem metade dos pontos)
    UINT w = 0, h = 0;
    bool scaled = false;
};

/** A imagem centralizada no quadro. */
inline Placement Place(Size source, Size canvas) {
    const double scale = FitScale(source, canvas);
    Placement p;
    p.w = std::min(Scaled(source.w, scale), canvas.w);
    p.h = std::min(Scaled(source.h, scale), canvas.h);
    p.x = (canvas.w - p.w) / 2 & ~1u;
    p.y = (canvas.h - p.h) / 2 & ~1u;
    p.scaled = p.w != source.w || p.h != source.h;
    return p;
}
