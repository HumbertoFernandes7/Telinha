// SPDX-License-Identifier: GPL-3.0-or-later
#include "gpu.h"

#include <dxgi1_6.h>
#include <winternl.h>   // NTSTATUS, que o d3dkmthk.h usa

#include <d3dkmthk.h>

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

/** Sem resposta do Windows, vale como placa de verdade. */
bool OnlyShows(LUID luid) {
    D3DKMT_OPENADAPTERFROMLUID open = { luid };
    if (D3DKMTOpenAdapterFromLuid(&open) < 0) return false;
    D3DKMT_ADAPTERTYPE type = {};
    D3DKMT_QUERYADAPTERINFO query = { open.hAdapter, KMTQAITYPE_ADAPTERTYPE, &type, sizeof(type) };
    const bool known = D3DKMTQueryAdapterInfo(&query) >= 0;
    const D3DKMT_CLOSEADAPTER close = { open.hAdapter };
    (void)D3DKMTCloseAdapter(&close);
    return known && !Draws(type.Value);
}

/** -1 = o Windows nao respondeu. */
int GpuClass() {
    D3DKMT_SCHEDULINGPRIORITYCLASS current = {};
    return D3DKMTGetProcessSchedulingPriorityClass(GetCurrentProcess(), &current) >= 0 ? current : -1;
}

}  // namespace

static_assert(kGpuClassHigh == D3DKMT_SCHEDULINGPRIORITYCLASS_HIGH);

void RaiseGpuPriority() {
    // recusado, a live segue na classe que tem: o gpuClass do --stats mostra qual e
    if (RaisesToHigh(GpuClass())) (void)D3DKMTSetProcessSchedulingPriorityClass(GetCurrentProcess(), D3DKMT_SCHEDULINGPRIORITYCLASS_HIGH);
}

const char* GpuPriority() {
    static constexpr const char* kNames[] = { "idle", "below_normal", "normal", "above_normal", "high", "realtime" };
    const int current = GpuClass();
    return current >= 0 && current < static_cast<int>(std::size(kNames)) ? kNames[current] : "unknown";
}

void Gpu::Open(HMONITOR monitor, bool hevc) {
    winrt::com_ptr<IDXGIFactory1> factory;
    Check(CreateDXGIFactory1(IID_PPV_ARGS(factory.put())), "gpu");

    std::vector<winrt::com_ptr<IDXGIAdapter1>> adapters;
    std::vector<std::pair<UINT, UINT>> codes;
    winrt::com_ptr<IDXGIAdapter1> adapter;
    for (UINT i = 0; SUCCEEDED(factory->EnumAdapters1(i, adapter.put())); i++) {
        DXGI_ADAPTER_DESC1 desc = {};
        if (SUCCEEDED(adapter->GetDesc1(&desc)) && !(desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) && !OnlyShows(desc.AdapterLuid)) {
            adapters.push_back(adapter);
            codes.emplace_back(desc.VendorId, desc.DeviceId);
        }
        adapter = nullptr;
    }
    // a placa do monitor primeiro: na outra, cada quadro atravessaria o barramento
    std::stable_partition(adapters.begin(), adapters.end(), [&](const auto& a) { return Shows(a.get(), monitor); });

    for (const auto& a : adapters) {
        DXGI_ADAPTER_DESC1 desc = {};
        a->GetDesc1(&desc);
        if (hevc && !FindHevcEncoder(desc.AdapterLuid)) continue;
        const D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
        Check(D3D11CreateDevice(a.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                  D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT, &level, 1, D3D11_SDK_VERSION,
                  device.put(), nullptr, context.put()),
            "gpu");
        // o codificador e a captura usam o mesmo dispositivo nas threads deles
        device.as<ID3D11Multithread>()->SetMultithreadProtected(TRUE);
        luid = desc.AdapterLuid;
        vendorId = desc.VendorId;
        deviceId = desc.DeviceId;
        twins = static_cast<UINT>(std::count(codes.begin(), codes.end(), std::pair{ vendorId, deviceId })) - 1;
        name = Utf8(desc.Description);
        RaiseGpuPriority();
        return;
    }
    if (!hevc) throw StageError{ "gpu", DXGI_ERROR_NOT_FOUND };
    throw StageError{ "no-hevc", MF_E_TOPO_CODEC_NOT_FOUND };
}
