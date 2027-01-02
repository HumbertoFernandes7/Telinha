// SPDX-License-Identifier: GPL-3.0-or-later
#include "capture.h"

#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.Metadata.h>

using namespace winrt::Windows::Graphics::Capture;
using winrt::Windows::Foundation::Metadata::ApiInformation;
using winrt::Windows::Graphics::DirectX::DirectXPixelFormat;

namespace {

// 2 sendo codificados + 1 esperando a vez + 1 para o Windows desenhar o proximo
constexpr int kBuffers = 4;
constexpr UINT kPoolStep = 128;   // a janela que esta sendo esticada nao recria a fila a cada ponto
constexpr wchar_t kSession[] = L"Windows.Graphics.Capture.GraphicsCaptureSession";

Size ToSize(winrt::Windows::Graphics::SizeInt32 s) {
    return { static_cast<UINT>(s.Width > 0 ? s.Width : 1), static_cast<UINT>(s.Height > 0 ? s.Height : 1) };
}

winrt::Windows::Graphics::SizeInt32 ToSizeInt32(Size s) { return { static_cast<int32_t>(s.w), static_cast<int32_t>(s.h) }; }

}  // namespace

void CapturedFrame::Release() {
    texture = nullptr;
    frame = nullptr;   // sem o Close, que o tiraria tambem de outro dono
}

Capture::~Capture() {
    try {
        Close();
    } catch (...) {
        // encerrando: nao ha o que fazer
    }
}

void Capture::Open(const Gpu& gpu, HMONITOR monitor, HWND window, Hns minInterval, int extra) {
    try {
        if (!GraphicsCaptureSession::IsSupported()) throw StageError{ "capture-unsupported", E_NOTIMPL };

        winrt::com_ptr<::IInspectable> inspectable;
        Check(CreateDirect3D11DeviceFromDXGIDevice(gpu.device.as<IDXGIDevice>().get(), inspectable.put()), "capture-device");
        device_ = inspectable.as<winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice>();

        const auto interop = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        const auto iid = winrt::guid_of<GraphicsCaptureItem>();
        Check(monitor ? interop->CreateForMonitor(monitor, iid, winrt::put_abi(item_)) : interop->CreateForWindow(window, iid, winrt::put_abi(item_)),
            "capture-item");

        source_ = ToSize(item_.Size());
        poolSize_ = monitor ? source_ : Size{ RoundUp(source_.w, kPoolStep), RoundUp(source_.h, kPoolStep) };
        buffers_ = kBuffers + extra;
        pool_ = Direct3D11CaptureFramePool::CreateFreeThreaded(device_, DirectXPixelFormat::B8G8R8A8UIntNormalized, buffers_, ToSizeInt32(poolSize_));
        session_ = pool_.CreateCaptureSession(item_);

        session_.IsCursorCaptureEnabled(true);
        if (ApiInformation::IsPropertyPresent(kSession, L"IsBorderRequired")) {
            try {
                session_.IsBorderRequired(false);
                borderOff_ = !session_.IsBorderRequired();
            } catch (const winrt::hresult_error&) {
                borderOff_ = false;   // a borda amarela fica; a captura funciona igual
            }
        }
        if (minInterval > 0 && ApiInformation::IsPropertyPresent(kSession, L"MinUpdateInterval")) {
            session_.MinUpdateInterval(winrt::Windows::Foundation::TimeSpan(minInterval));
            throttled_ = true;
        }

        frameToken_ = pool_.FrameArrived([signals = signals_, handle = arrived.get()](const auto&, const auto&) {
            signals->time = Now();
            SetEvent(handle);
        });
        closedToken_ = item_.Closed([signals = signals_, handle = arrived.get()](const auto&, const auto&) {
            signals->closed = true;
            SetEvent(handle);
        });
        session_.StartCapture();
    } catch (const winrt::hresult_error& e) {
        throw StageError{ "capture", e.code() };
    }
}

void Capture::Close() {
    if (item_) item_.Closed(closedToken_);
    if (pool_) pool_.FrameArrived(frameToken_);
    if (session_) session_.Close();
    if (pool_) pool_.Close();
    session_ = nullptr;
    pool_ = nullptr;
    item_ = nullptr;
}

void Capture::FitPool(Size content) {
    const Size wanted = { RoundUp(content.w, kPoolStep), RoundUp(content.h, kPoolStep) };
    const bool tight = content.w > poolSize_.w || content.h > poolSize_.h;
    const bool loose = wanted.w + 2 * kPoolStep < poolSize_.w || wanted.h + 2 * kPoolStep < poolSize_.h;
    if (!tight && !loose) return;
    poolSize_ = wanted;
    pool_.Recreate(device_, DirectXPixelFormat::B8G8R8A8UIntNormalized, buffers_, ToSizeInt32(poolSize_));
}

UINT Capture::Latest(CapturedFrame& out) {
    UINT count = 0;
    try {
        for (auto frame = pool_.TryGetNextFrame(); frame; frame = pool_.TryGetNextFrame()) {
            count++;
            out.Release();
            out.frame = frame;
        }
        if (!count) return 0;

        const auto access = out.frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
        Check(access->GetInterface(IID_PPV_ARGS(out.texture.put())), "capture-frame");
        source_ = ToSize(out.frame.ContentSize());
        out.content = { std::min(source_.w, poolSize_.w), std::min(source_.h, poolSize_.h) };
        out.composed = out.frame.SystemRelativeTime().count();
        out.arrived = signals_->time;
        FitPool(source_);
    } catch (const winrt::hresult_error& e) {
        throw StageError{ "capture-frame", e.code() };
    }
    return count;
}
