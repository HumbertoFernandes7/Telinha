// SPDX-License-Identifier: GPL-3.0-or-later
#include "gpu.h"

#include <dxgi1_6.h>

#include <algorithm>
#include <vector>

#include "encoder.h"
#include "json.h"

namespace {

bool Shows(IDXGIAdapter1* adapter, HMONITOR monitor) {
    winrt::com_ptr<IDXGIOutput> output;
    for (UINT i = 0; SUCCEEDED(adapter->EnumOutputs(i, output.put())); i++) {
        DXGI_OUTPUT_DESC desc = {};
        if (SUCCEEDED(output->GetDesc(&desc)) && desc.Monitor == monitor) return true;
        output = nullptr;
    }
    return false;
}

}  // namespace

void Gpu::Open(HMONITOR monitor) {
    winrt::com_ptr<IDXGIFactory1> factory;
    Check(CreateDXGIFactory1(IID_PPV_ARGS(factory.put())), "gpu");

    std::vector<winrt::com_ptr<IDXGIAdapter1>> adapters;
    winrt::com_ptr<IDXGIAdapter1> adapter;
    for (UINT i = 0; SUCCEEDED(factory->EnumAdapters1(i, adapter.put())); i++) {
        DXGI_ADAPTER_DESC1 desc = {};
        if (SUCCEEDED(adapter->GetDesc1(&desc)) && !(desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) adapters.push_back(adapter);
        adapter = nullptr;
    }
    // a placa do monitor primeiro: na outra, cada quadro atravessaria o barramento
    std::stable_partition(adapters.begin(), adapters.end(), [&](const auto& a) { return Shows(a.get(), monitor); });

    for (const auto& a : adapters) {
        DXGI_ADAPTER_DESC1 desc = {};
        a->GetDesc1(&desc);
        if (!FindHevcEncoder(desc.AdapterLuid)) continue;
        const D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
        Check(D3D11CreateDevice(a.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                  D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT, &level, 1, D3D11_SDK_VERSION,
                  device.put(), nullptr, context.put()),
            "gpu");
        // o codificador e a captura usam o mesmo dispositivo nas threads deles
        device.as<ID3D11Multithread>()->SetMultithreadProtected(TRUE);
        luid = desc.AdapterLuid;
        name = Utf8(desc.Description);
        return;
    }
    throw StageError{ "no-hevc", MF_E_TOPO_CODEC_NOT_FOUND };
}
