// SPDX-License-Identifier: GPL-3.0-or-later
// A live: liga captura -> conversao -> codificador -> saida. Uma thread so, que dorme ate alguem avisar.
#pragma once

#include <deque>
#include <optional>

#include "capture.h"
#include "common.h"
#include "control.h"
#include "converter.h"
#include "encoder.h"
#include "gpu.h"
#include "hevc.h"
#include "options.h"
#include "pacer.h"
#include "stats.h"

class Live {
public:
    explicit Live(const Options& options) : options_(options) { }
    /** Roda ate alguem mandar parar. Lanca StageError. */
    void Run();

private:
    struct InFlight {
        CapturedFrame source;   // segura a imagem da captura ate a placa terminar de ler
        Hns time;               // hora que foi com ele: e por ela que a saida acha o quadro
        Hns composed, arrived, submitted;
        bool repeated;
    };

    void Open();
    const char* Loop();   // devolve o motivo do fim
    void TakeFrames();
    void Pump();
    void Encode(bool repeat);
    void CollectOutput();
    void DropOldest();
    void CheckEncoder();
    void ApplyCommands();
    void ReportSize();
    bool SourceAlive() const;
    void Write(const BYTE* data, size_t size);

    Options options_;
    Control control_;
    Event encoderSignal_;
    WaitTimer pace_, tick_;
    Gpu gpu_;
    Capture capture_;
    std::optional<Converter> converter_;
    Encoder encoder_{ encoderSignal_.get() };
    std::optional<Pacer> pacer_;
    Repeater repeater_;
    ParameterSets parameters_;
    Stats stats_;
    winrt::file_handle file_;

    CapturedFrame pending_;
    std::deque<InFlight> inFlight_;
    bool key_ = true;
    Size lastSource_;
    Hns sourceChanged_ = 0;   // 0 = o tamanho dela ja foi avisado
    Hns lastTime_ = 0;
    bool outputBroken_ = false;
    bool delivered_ = false;   // saiu algum quadro desde a ultima conferencia
    int silentTicks_ = 0;
};
