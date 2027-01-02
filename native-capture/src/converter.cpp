// SPDX-License-Identifier: GPL-3.0-or-later
#include "converter.h"

#include <mfapi.h>

// gerados pelo fxc a partir do nv12.hlsl e do bgra.hlsl (ver build.cmd): nenhum compilador de shader vai junto com o programa
#include "ps_bgra_copy.h"
#include "ps_bgra_scale.h"
#include "ps_chroma.h"
#include "ps_luma_copy.h"
#include "ps_luma_scale.h"
#include "vs_full.h"

namespace {

constexpr size_t kMaxViews = 6;   // as texturas da fila da captura (com as imagens); mais que isso sao de uma fila que ja foi trocada

struct Map {   // igual ao cbuffer do nv12.hlsl
    float uvScale[2], uvMax[2], outPixel[2], spread[2];
};

/** A captura e o codificador usam o mesmo contexto nas threads deles: os comandos de um quadro saem juntos, sem ninguem no meio. */
struct ContextLock {
    explicit ContextLock(ID3D11Multithread* lock) : lock_(lock) { lock_->Enter(); }
    ~ContextLock() { lock_->Leave(); }
    ContextLock(const ContextLock&) = delete;
    ContextLock& operator=(const ContextLock&) = delete;

private:
    ID3D11Multithread* lock_;
};

/** Chamado pelo Media Foundation quando o ultimo dono do quadro o solta: a textura volta a ficar livre. */
template <typename State>
struct SlotRelease : winrt::implements<SlotRelease<State>, IMFAsyncCallback> {
    SlotRelease(std::shared_ptr<State> state, int slot, HANDLE signal) : state_(std::move(state)), slot_(slot), signal_(signal) { }
    STDMETHODIMP GetParameters(DWORD*, DWORD*) noexcept override { return E_NOTIMPL; }
    STDMETHODIMP Invoke(IMFAsyncResult*) noexcept override {
        state_->users[static_cast<size_t>(slot_)]--;
        SetEvent(signal_);
        return S_OK;
    }

private:
    std::shared_ptr<State> state_;
    int slot_;
    HANDLE signal_;
};

}  // namespace

Painter::Painter(const Gpu& gpu, Size canvas, DXGI_FORMAT format)
    : device_(gpu.device), context_(gpu.context), lock_(gpu.device.as<ID3D11Multithread>()), canvas_(canvas), format_(format) {
    Check(device_->CreateVertexShader(g_VsFull, sizeof(g_VsFull), nullptr, vertex_.put()), "convert");
    if (format_ == DXGI_FORMAT_NV12) {
        Check(device_->CreatePixelShader(g_PsLumaCopy, sizeof(g_PsLumaCopy), nullptr, copy_.put()), "convert");
        Check(device_->CreatePixelShader(g_PsLumaScale, sizeof(g_PsLumaScale), nullptr, scale_.put()), "convert");
        Check(device_->CreatePixelShader(g_PsChroma, sizeof(g_PsChroma), nullptr, chroma_.put()), "convert");
    } else {
        Check(device_->CreatePixelShader(g_PsBgraCopy, sizeof(g_PsBgraCopy), nullptr, copy_.put()), "convert");
        Check(device_->CreatePixelShader(g_PsBgraScale, sizeof(g_PsBgraScale), nullptr, scale_.put()), "convert");
    }

    D3D11_SAMPLER_DESC sampler = {};
    sampler.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
    sampler.AddressU = sampler.AddressV = sampler.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    Check(device_->CreateSamplerState(&sampler, sampler_.put()), "convert");

    const CD3D11_BUFFER_DESC buffer(sizeof(Map), D3D11_BIND_CONSTANT_BUFFER);
    Check(device_->CreateBuffer(&buffer, nullptr, map_.put()), "convert");
}

Painting Painter::Create(UINT misc) const {
    const CD3D11_TEXTURE2D_DESC desc(format_, canvas_.w, canvas_.h, 1, 1, D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE,
        D3D11_USAGE_DEFAULT, 0, 1, 0, misc);
    Painting t;
    Check(device_->CreateTexture2D(&desc, nullptr, t.texture.put()), "convert-texture");
    const CD3D11_RENDER_TARGET_VIEW_DESC main(t.texture.get(), D3D11_RTV_DIMENSION_TEXTURE2D, chroma_ ? DXGI_FORMAT_R8_UNORM : format_);
    const CD3D11_RENDER_TARGET_VIEW_DESC chroma(t.texture.get(), D3D11_RTV_DIMENSION_TEXTURE2D, DXGI_FORMAT_R8G8_UNORM);
    Check(device_->CreateRenderTargetView(t.texture.get(), &main, t.main.put()), "convert-texture");
    if (chroma_) Check(device_->CreateRenderTargetView(t.texture.get(), &chroma, t.chroma.put()), "convert-texture");
    return t;
}

ID3D11ShaderResourceView* Painter::ViewOf(ID3D11Texture2D* texture) {
    for (const auto& [known, view] : views_)
        if (known == texture) return view.get();
    if (views_.size() >= kMaxViews) views_.clear();
    winrt::com_ptr<ID3D11ShaderResourceView> view;
    Check(device_->CreateShaderResourceView(texture, nullptr, view.put()), "convert-view");
    views_.emplace_back(texture, view);
    return views_.back().second.get();
}

void Painter::Draw(const CapturedFrame& frame, const Painting& target) {
    D3D11_TEXTURE2D_DESC source = {};
    frame.texture->GetDesc(&source);
    const Placement p = Place(frame.content, canvas_);
    const float texW = static_cast<float>(source.Width), texH = static_cast<float>(source.Height);
    const float contentW = static_cast<float>(frame.content.w), contentH = static_cast<float>(frame.content.h);
    const float pixelW = contentW / texW / static_cast<float>(p.w), pixelH = contentH / texH / static_cast<float>(p.h);
    // tamanho impar: desenha um ponto a mais (repete a borda), porque a cor tem metade dos pontos e precisa de par. Em BGRA tambem:
    // quem receber vai virar NV12, e a barra preta mancharia a cor da borda
    const UINT drawW = RoundUp(p.w, 2), drawH = RoundUp(p.h, 2);
    const float spread = p.scaled ? 0.25f : 0.0f;
    const Map map = { { pixelW * static_cast<float>(drawW), pixelH * static_cast<float>(drawH) },
        { (contentW - 0.5f) / texW, (contentH - 0.5f) / texH }, { pixelW, pixelH }, { spread, spread } };

    ID3D11ShaderResourceView* view = ViewOf(frame.texture.get());
    ID3D11DeviceContext* c = context_.get();
    const ContextLock locked(lock_.get());
    c->UpdateSubresource(map_.get(), 0, nullptr, &map, 0, 0);
    if (p.w != canvas_.w || p.h != canvas_.h) {   // tem barra: limpa sempre, porque o encaixe anterior pode ter sido outro
        constexpr float kBlack[4] = { 0, 0, 0, 1 };
        constexpr float kBlackY[4] = { 16.0f / 255.0f, 0, 0, 0 };
        constexpr float kBlackUv[4] = { 128.0f / 255.0f, 128.0f / 255.0f, 0, 0 };
        c->ClearRenderTargetView(target.main.get(), chroma_ ? kBlackY : kBlack);
        if (chroma_) c->ClearRenderTargetView(target.chroma.get(), kBlackUv);
    }

    ID3D11SamplerState* sampler = sampler_.get();
    ID3D11Buffer* constants = map_.get();
    c->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    c->VSSetShader(vertex_.get(), nullptr, 0);
    c->VSSetConstantBuffers(0, 1, &constants);
    c->PSSetConstantBuffers(0, 1, &constants);
    c->PSSetSamplers(0, 1, &sampler);
    c->PSSetShaderResources(0, 1, &view);

    const auto draw = [&](ID3D11RenderTargetView* plane, ID3D11PixelShader* shader, UINT divide) {
        const CD3D11_VIEWPORT viewport(static_cast<float>(p.x / divide), static_cast<float>(p.y / divide),
            static_cast<float>(drawW / divide), static_cast<float>(drawH / divide));
        c->OMSetRenderTargets(1, &plane, nullptr);
        c->RSSetViewports(1, &viewport);
        c->PSSetShader(shader, nullptr, 0);
        c->Draw(3, 0);
    };
    draw(target.main.get(), p.scaled ? scale_.get() : copy_.get(), 1);
    if (chroma_) draw(target.chroma.get(), chroma_.get(), 2);

    // solta os dois lados: o Windows vai redesenhar na textura da captura e alguem vai ler a de saida
    ID3D11ShaderResourceView* const noView = nullptr;
    c->PSSetShaderResources(0, 1, &noView);
    c->OMSetRenderTargets(0, nullptr, nullptr);
    c->Flush();
}

Converter::Converter(const Gpu& gpu, Size canvas, HANDLE released) : painter_(gpu, canvas, DXGI_FORMAT_NV12) {
    for (int i = 0; i < kSlots; i++) {
        Slot& s = slots_[static_cast<size_t>(i)];
        s.image = painter_.Create();
        s.onRelease = winrt::make<SlotRelease<Busy>>(busy_, i, released);
    }
}

bool Converter::Draw(const CapturedFrame& frame) {
    int free = -1;
    for (int i = 0; i < kSlots && free < 0; i++)
        if (i != last_ && busy_->users[static_cast<size_t>(i)] == 0) free = i;
    if (free < 0) return false;
    painter_.Draw(frame, slots_[static_cast<size_t>(free)].image);
    last_ = free;
    return true;
}

winrt::com_ptr<IMFSample> Converter::Sample(Hns time, Hns duration) {
    const Slot& slot = slots_[static_cast<size_t>(last_)];
    winrt::com_ptr<IMFMediaBuffer> buffer;
    Check(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), slot.image.texture.get(), 0, FALSE, buffer.put()), "convert-sample");
    DWORD length = 0;
    Check(buffer.as<IMF2DBuffer>()->GetContiguousLength(&length), "convert-sample");
    Check(buffer->SetCurrentLength(length), "convert-sample");

    winrt::com_ptr<IMFTrackedSample> tracked;
    Check(MFCreateTrackedSample(tracked.put()), "convert-sample");
    const auto sample = tracked.as<IMFSample>();
    Check(sample->AddBuffer(buffer.get()), "convert-sample");
    Check(sample->SetSampleTime(time), "convert-sample");
    Check(sample->SetSampleDuration(duration), "convert-sample");
    Check(tracked->SetAllocator(slot.onRelease.get(), nullptr), "convert-sample");
    busy_->users[static_cast<size_t>(last_)]++;
    return sample;
}
