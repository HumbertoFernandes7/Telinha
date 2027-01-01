// SPDX-License-Identifier: GPL-3.0-or-later
// Ritmo: no maximo `fps` quadros por segundo na media, decididos pela hora da propria imagem, nunca por um relogio nosso.
#pragma once

#include <algorithm>

#include "common.h"

/**
 * Menor intervalo entre as imagens que pedimos ao Windows. Ele entrega a primeira DEPOIS desse tempo, e o jogo nao anda no passo da
 * live: pedir um passo inteiro com o jogo a 90 por segundo (11 ms) pula uma sim, uma nao, e a live cai para 45. Com meio passo nao
 * falta imagem a nenhum jogo de `fps` para cima. Meio intervalo do monitor a menos, para cair no quadro certo dele; e nunca zero, que
 * deixaria valer o limite do Windows, de 60 por segundo, com o mesmo defeito.
 */
constexpr Hns CaptureInterval(UINT fps, Hns refresh) { return std::max((kHnsPerSecond / fps - refresh) / 2, kHnsPerMs); }

class Pacer {
public:
    /** `refresh` = intervalo do monitor. */
    Pacer(UINT fps, Hns refresh) : step_(kHnsPerSecond / fps), refresh_(refresh), slack_(std::min(refresh, step_) / 2) { }

    /**
     * 0 = codifica ja. Senao, quanto esperar por um quadro mais novo; se nenhum vier, este sai assim mesmo (e assim que a
     * ultima imagem antes de a tela parar nao fica para tras).
     */
    Hns Hold(Hns t) const {
        const Hns from = next_ - slack_;
        return t >= from ? 0 : from - t + refresh_ + kHnsPerMs;   // o primeiro que serve vem ate um intervalo do monitor depois
    }

    /** A hora do proximo anda de passo em passo, e nao a partir deste: o que saiu atrasado (ate um passo) e recuperado. */
    void Took(Hns t) { next_ = std::max(next_ + step_, t); }

private:
    Hns step_, refresh_, slack_;
    Hns next_ = 0;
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
