// SPDX-License-Identifier: GPL-3.0-or-later
// Comandos pelo stdin, uma linha JSON cada. Quem abriu o programa DEVE manter o stdin aberto: se ele fecha, a live acaba.
//     {"cmd":"keyframe"}               quadro-chave no proximo quadro (com a tela parada, refaz o ultimo)
//     {"cmd":"bitrate","kbps":8000}    troca a taxa no ar
//     {"cmd":"stop"}                   encerra
// Pedido o fim, o programa tem 3 s para sair sozinho; depois disso a leitura do stdin derruba o processo.
#pragma once

#include <atomic>
#include <string>

#include "common.h"

class Control {
public:
    Event stop{ true };          // stdin fechado, pipe quebrado ou "stop"
    Event changed;               // chegou comando
    std::atomic<bool> keyframe{ false };
    std::atomic<UINT> kbps{ 0 }; // 0 = nada novo

    void Start();

private:
    static DWORD WINAPI Reader(LPVOID self);
    /** false = mandaram parar. */
    bool Handle(const std::string& line);
};
