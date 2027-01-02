// SPDX-License-Identifier: GPL-3.0-or-later
// Numeros do --stats: uma linha por segundo e o total no fim. Memoria fixa, por mais longa que seja a live.
#pragma once

#include <array>

#include "common.h"
#include "layout.h"

/** Tempos em caixas de 0,1 ms ate 200 ms: percentil sem guardar cada valor. */
class Histogram {
public:
    void Add(Hns t);
    double MeanMs() const { return count_ ? Ms(sum_) / static_cast<double>(count_) : 0; }
    double MaxMs() const { return Ms(max_); }
    double PercentileMs(double p) const;
    void Clear() { *this = Histogram(); }

private:
    static constexpr size_t kBuckets = 2000;
    std::array<uint32_t, kBuckets + 1> buckets_{};
    uint64_t count_ = 0;
    Hns sum_ = 0;
    Hns max_ = 0;
};

struct NetStats;

/** As imagens do segundo que passou (images.h). */
struct ImageStats {
    UINT sent = 0;
    UINT dropped = 0;   // a vez dela passou sem textura livre (ou com a placa atrasada)
    UINT refused = 0;   // "free" repetido, invalido ou de outro conjunto
    UINT out = 0;       // com quem recebe, agora
};

class Stats {
public:
    void Captured(UINT frames) {
        newest_ = Now();
        if (!first_) first_ = newest_;
        now_.captured += frames;
    }
    void Skipped(UINT frames) { now_.skipped += frames; }
    /** `composed` = hora da imagem (o Windows da a hora em que ela APARECE na tela, uns 6 ms depois do aviso); `arrived` = aviso da captura. */
    void Encoded(Hns composed, Hns arrived, Hns submitted, Hns done, size_t bytes, bool key, bool repeated);
    /** Linha do segundo que passou; zera a contagem dele. `net`: so na live pelo servidor; `images`: so com --images. */
    bool SendSecond(Size out, const char* gpuClass, const NetStats* net = nullptr, const ImageStats* images = nullptr);
    bool SendTotal(const char* reason);

private:
    struct Counters {
        UINT captured = 0, encoded = 0, skipped = 0, keys = 0, repeated = 0;
        unsigned long long bytes = 0;
        Histogram total;    // aviso da captura -> bits prontos
        Histogram encode;   // entregue ao codificador -> bits prontos
        Histogram gap;      // entre a hora de dois quadros codificados seguidos
    };
    void Roll();

    Counters now_, all_;
    Hns start_ = Now();
    Hns second_ = start_;
    Hns first_ = 0;   // primeiro quadro: a media de fps nao conta o tempo de abrir
    Hns newest_ = start_;   // ultima imagem nova da captura
    Hns last_ = 0;
};
