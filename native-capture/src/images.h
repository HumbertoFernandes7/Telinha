// SPDX-License-Identifier: GPL-3.0-or-later
// A saida de imagens: cada quadro vai numa textura BGRA que outro processo (o principal do Discord) importa direto da placa. Sao
// poucas, em rodizio, e a que esta com ele nunca e reescrita antes do "free". Comeca desligada, sem textura nenhuma.
// BGRA e nao NV12: com NV12 cada amigo a mais pesava na placa e tirava FPS do jogo; com BGRA, nao (medido em 02/01/2027).
#pragma once

#include <d3d11_4.h>

#include <deque>
#include <optional>
#include <vector>

#include "capture.h"
#include "common.h"
#include "converter.h"
#include "gpu.h"
#include "layout.h"
#include "pacer.h"
#include "stats.h"

class Images {
public:
    static constexpr size_t kMaxDrawing = 2;   // esperando a placa: mais que isso so soma atraso

    Event drawn;      // a placa terminou uma: hora do Pump
    WaitTimer pace;   // idem: chegou a vez da que esperava, ou de repetir a ultima

    /** `target`: o processo que recebe. */
    void Open(const Gpu& gpu, Size canvas, UINT fps, Hns refresh, DWORD target);
    void Close();
    /** Joga fora o conjunto de texturas e, com `on`, cria outro. Lanca StageError. */
    void Switch(bool on);
    bool On() const { return !slots_.empty(); }
    /** Fecha o que foi posto no outro processo, sem tocar na placa. */
    void CloseRemote();

    /** A imagem mais nova da captura. */
    void Take(const CapturedFrame& frame);
    /** Quem recebeu nao usa mais esta textura. */
    void Free(unsigned long long set, unsigned long long i);
    /** Manda as que a placa terminou e desenha a mais nova, se e a vez dela e ha textura livre. Nunca espera. */
    void Pump();

    /** Texturas que estao com quem recebe. */
    UINT Out() const;
    ImageStats TakeStats();

private:
    enum class State { free, drawing, out };
    struct Slot {
        Painting image;
        HANDLE remote = nullptr;   // so vale no outro processo
        State state = State::free;
    };
    struct Drawing {
        CapturedFrame source;   // segura a imagem da captura ate a placa terminar de ler
        size_t slot;
        Hns time;
        UINT64 fence;
    };
    void Draw(size_t i);
    void Send(size_t i, Hns time);

    UINT vendorId_ = 0, deviceId_ = 0, twins_ = 0;
    std::optional<Painter> painter_;
    std::optional<Pacer> pacer_;
    Repeater repeater_;
    winrt::handle target_;
    winrt::com_ptr<ID3D11DeviceContext4> context_;
    winrt::com_ptr<ID3D11Fence> fence_;
    UINT64 fenceValue_ = 0;

    std::vector<Slot> slots_;
    std::deque<Drawing> drawing_;
    CapturedFrame latest_;   // fica com ela mesmo depois de mandar: com a tela parada, um conjunto novo comeca por ela
    bool fresh_ = false;     // ela ainda nao foi desenhada
    bool due_ = false;       // e a vez dela ja chegou
    int last_ = -1;          // a ultima textura mandada
    unsigned long long set_ = 0;
    long long count_ = 0;
    Hns lastTime_ = 0;
    ImageStats stats_;
};
