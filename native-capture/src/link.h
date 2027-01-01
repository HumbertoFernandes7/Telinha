// SPDX-License-Identifier: GPL-3.0-or-later
// A parte da live pelo servidor que e da thread principal: conta o que houve a quem abriu o programa, escolhe a taxa e diz quando
// codificar. O programa de prova (test/prova.cpp) usa esta mesma classe, com um video gravado no lugar da placa.
#pragma once

#include "common.h"
#include "transport.h"

/** A taxa do codificador: a pedida ou o teto do servidor, a menor. Diferenca de menos de 5% nao compensa mexer nele. */
UINT NextRate(UINT current, UINT wanted, UINT cap);

class Link {
public:
    /** `signal`: avisado quando e hora de chamar Update. */
    Link(HANDLE signal, UINT kbps) : transport_(signal), wanted_(kbps), rate_(kbps) { transport_.SetRate(kbps); }

    /** Abre a porta e diz as rotas deste PC ({"ev":"routes"}), com a da internet se o servidor `stun` responder (vazio = nem pergunta). */
    void Open(const std::wstring& stun);
    void Connect(const Session& session) { transport_.Connect(session); }
    /** TCHAU ao servidor. */
    void Close() { transport_.Close(); }

    struct News {
        bool started = false;        // ligou ou voltou de um silencio
        bool key = false;            // a proxima imagem tem de ser quadro-chave
        UINT kbps = 0;               // taxa nova do codificador; 0 = a mesma
        const char* end = nullptr;   // motivo do fim
    };
    News Update();
    /** Fora disto nada pode ser codificado: seria trabalho jogado fora, e imagem velha na volta. */
    bool Sending() const { return sending_; }
    /** Pediram outra taxa. Devolve a que vale, que o teto pode segurar. */
    UINT Want(UINT kbps);

    void Send(ByteSpan prefix, ByteSpan image, Hns time, bool key) { transport_.Send(prefix, image, time, key); }
    NetStats TakeStats() { return transport_.TakeStats(); }

private:
    void SetRate(UINT kbps);

    Transport transport_;
    bool sending_ = false;
    UINT wanted_, rate_;
    UINT cap_ = 0;
};
