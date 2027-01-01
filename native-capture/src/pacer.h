// SPDX-License-Identifier: GPL-3.0-or-later
// Ritmo: no maximo `fps` quadros por segundo na media, decididos pela hora da propria imagem, nunca por um relogio nosso.
#pragma once

#include <algorithm>

#include "common.h"

class Pacer {
public:
    /** `refresh` = intervalo do monitor. */
    Pacer(UINT fps, Hns refresh) : step_(kHnsPerSecond / fps), refresh_(refresh), slack_(std::min(refresh, step_) / 2) { }

    /**
     * 0 = codifica ja. Senao, quanto esperar por um quadro mais novo; se nenhum vier, este sai assim mesmo (e assim que a
     * ultima imagem antes de a tela parar nao fica para tras).
     */
    Hns Hold(Hns t) const {
        // perto demais do anterior, ou a media passou do limite (monitor de 75 Hz: larga 1 em cada 5)
        const Hns from = std::max(last_ + step_ - slack_, budget_ - step_ - slack_);
        return t >= from ? 0 : std::max(from - t, refresh_) + kHnsPerMs;
    }

    void Took(Hns t) {
        last_ = t;
        budget_ = std::max(budget_, t) + step_;
    }

private:
    Hns step_, refresh_, slack_;
    Hns last_ = 0;
    Hns budget_ = 0;
};

/**
 * Tela parada: a ultima imagem sai de novo 100 ms depois e, dai, 1 vez por segundo. Se ela se perdesse no caminho, quem assiste
 * ficaria com uma velha ate a tela mexer.
 */
class Repeater {
public:
    /** Saiu uma imagem; `repeated` = era a mesma de novo. Devolve quanto falta para repetir. */
    Hns Sent(Hns now, bool repeated) {
        const Hns wait = repeated ? kHnsPerSecond : kHnsPerSecond / 10;
        due_ = now + wait;
        return wait;
    }
    bool Due(Hns now) const { return now >= due_ - kHnsPerMs; }   // o temporizador pode acordar um tico antes da hora

private:
    Hns due_ = 0;
};
