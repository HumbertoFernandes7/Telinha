// SPDX-License-Identifier: GPL-3.0-or-later
// A placa de video: um dispositivo D3D11 so nosso, na placa onde a fonte aparece e que sabe codificar H.265.
#pragma once

#include <d3d11_4.h>

#include <string>

#include "common.h"

struct Gpu {
    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    LUID luid = {};
    std::string name;

    /** `monitor` = onde a fonte esta. Lanca StageError se nenhuma placa servir. */
    void Open(HMONITOR monitor);
};
