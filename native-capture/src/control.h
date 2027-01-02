// SPDX-License-Identifier: GPL-3.0-or-later
// Comandos pelo stdin, uma linha JSON cada. Quem abriu o programa DEVE manter o stdin aberto: se ele fecha, a live acaba.
//     {"cmd":"connect","sid":1234567,"up":"<32 hex>","down":"<32 hex>","upsalt":"<8 hex>","downsalt":"<8 hex>","routes":"<ip>:<porta>,..."}
//                                      comeca a mandar ao servidor; um por programa, e so com --server
//     {"cmd":"keyframe"}               quadro-chave no proximo quadro (com a tela parada, refaz o ultimo)
//     {"cmd":"bitrate","kbps":8000}    troca a taxa no ar
//     {"cmd":"images","on":1}          so com --images: manda as imagens, num conjunto novo de texturas (images.h); 0 = para e fecha
//     {"cmd":"free","set":1,"i":2}     quem recebeu nao usa mais a textura 2 do conjunto 1
//     {"cmd":"stop"}                   encerra
// So vale o primeiro nivel de cada linha, e linha vazia e ignorada. Linha que nao e nenhum desses, campo invalido ou linha maior
// que 64 KB: vira um aviso de erro e o programa continua. Menos no "free", que vem 60 vezes por segundo: o errado so entra na conta.
// Pedido o fim, o programa tem 3 s para sair sozinho; depois disso a leitura do stdin derruba o processo.
#pragma once

#include <atomic>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

#include "common.h"
#include "transport.h"

struct Freed {
    unsigned long long set = 0, i = 0;
};

class Control {
public:
    Event stop{ true };          // stdin fechado, pipe quebrado ou "stop"
    Event changed;               // chegou comando
    std::atomic<bool> keyframe{ false };
    std::atomic<UINT> kbps{ 0 }; // 0 = nada novo
    std::atomic<int> images{ -1 };   // -1 = nada novo

    void Start();
    /** O motivo de cada linha recusada desde a ultima chamada. Nunca traz o texto da linha: nela pode haver chave. */
    std::vector<const char*> TakeRefused();
    /** O "connect", na primeira chamada depois que ele chega. */
    std::optional<Session> TakeConnect();
    /** Os "free" desde a ultima chamada, na ordem. O que veio torto vem como {0, 0}, que nao e de conjunto nenhum. */
    std::vector<Freed> TakeFreed();

private:
    static DWORD WINAPI Reader(LPVOID self);
    /** false = mandaram parar. */
    bool Handle(const std::string& line);
    void Refuse(const char* why);

    bool connected_ = false;   // ja veio um "connect"

    std::mutex mutex_;
    std::vector<const char*> refused_;
    std::optional<Session> session_;
    std::vector<Freed> freed_;
};
