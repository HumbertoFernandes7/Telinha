// SPDX-License-Identifier: GPL-3.0-or-later
// Uma passada na placa: encolhe ou amplia, poe a tarja preta e transforma em NV12, direto na textura que o codificador le.
#pragma once

#include <d3d11_4.h>
#include <mfidl.h>

#include <array>
#include <atomic>
#include <memory>
#include <vector>

#include "capture.h"
#include "common.h"
#include "gpu.h"
#include "layout.h"

class Converter {
public:
    /** `canvas`: o quadro que sai, sempre o mesmo. `released`: avisado quando o codificador solta uma textura. */
    Converter(const Gpu& gpu, Size canvas, HANDLE released);
    Size Canvas() const { return canvas_; }

    /** Desenha o quadro numa textura livre. false = o codificador ainda segura todas. */
    bool Draw(const CapturedFrame& frame);

    /** O ultimo quadro desenhado, pronto para o codificador (serve tambem para refazer a tela parada). */
    winrt::com_ptr<IMFSample> Sample(Hns time, Hns duration);
    bool HasImage() const { return last_ >= 0; }
    /** O codificador nao segura mais o ultimo quadro. */
    bool Released() const { return busy_->users[static_cast<size_t>(last_)] == 0; }

private:
    static constexpr int kSlots = 3;   // 2 no codificador + 1 para desenhar
    struct Busy {
        std::array<std::atomic<int>, kSlots> users{};
    };
    struct Slot {
        winrt::com_ptr<ID3D11Texture2D> texture;
        winrt::com_ptr<ID3D11RenderTargetView> luma, chroma;
        winrt::com_ptr<IMFAsyncCallback> onRelease;
    };
    ID3D11ShaderResourceView* ViewOf(ID3D11Texture2D* texture);

    winrt::com_ptr<ID3D11Device> device_;
    winrt::com_ptr<ID3D11DeviceContext> context_;
    winrt::com_ptr<ID3D11Multithread> lock_;
    winrt::com_ptr<ID3D11VertexShader> vertex_;
    winrt::com_ptr<ID3D11PixelShader> lumaCopy_, lumaScale_, chroma_;
    winrt::com_ptr<ID3D11SamplerState> sampler_;
    winrt::com_ptr<ID3D11Buffer> map_;
    std::vector<std::pair<ID3D11Texture2D*, winrt::com_ptr<ID3D11ShaderResourceView>>> views_;
    std::array<Slot, kSlots> slots_;
    std::shared_ptr<Busy> busy_ = std::make_shared<Busy>();
    Size canvas_;
    int last_ = -1;
};
