// SPDX-License-Identifier: GPL-3.0-or-later
// A placa de video: um dispositivo D3D11 so nosso, na placa onde a fonte aparece e, para codificar, que saiba H.265.
#pragma once

#include <d3d11_4.h>

#include <string>

#include "common.h"

struct Gpu {
    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    LUID luid = {};
    UINT vendorId = 0, deviceId = 0;
    std::string name;

    /** `monitor` = onde a fonte esta; `hevc` = so serve uma que codifique H.265. Lanca StageError se nenhuma servir. */
    void Open(HMONITOR monitor, bool hevc);

    /**
     * Roda `work`. Com a placa reiniciada, a primeira a falhar pode ser qualquer etapa, e a cada quadro: o erro que sai e sempre o
     * "gpu-lost", que diz a quem abriu o programa para abrir de novo.
     */
    template <typename Work>
    auto Watch(const Work& work) const {
        try {
            return work();
        } catch (...) {
            Check(device->GetDeviceRemovedReason(), "gpu-lost");
            throw;
        }
    }
};

constexpr int kGpuClassHigh = 4;   // D3DKMT_SCHEDULINGPRIORITYCLASS: 0 idle a 5 realtime

/**
 * So sobe. Quem ja esta em HIGH ou acima (o Discord pode por REALTIME) fica como esta: baixar de REALTIME para HIGH levou o
 * codificador do Discord de ~7 para ~400 ms por quadro com um jogo pesado (02/11/2026).
 */
constexpr bool RaisesToHigh(int current) { return current >= 0 && current < kGpuClassHigh; }

/** Pede HIGH no agendador da placa, para nao esperar atras de um jogo que usa a placa toda. Vale ate o programa acabar. */
void RaiseGpuPriority();
/** A classe em que o Windows deixou o programa, lida agora: "normal", "high", "realtime"... ou "unknown". */
const char* GpuPriority();
