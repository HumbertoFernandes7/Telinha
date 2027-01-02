// SPDX-License-Identifier: GPL-3.0-or-later
// Captura pelo Windows.Graphics.Capture, so por evento: sem imagem nova, nada acorda. A imagem fica na placa o tempo todo e
// e entregue como veio (sem copia); ela e nossa ate o quadro ser solto.
#pragma once

#include <d3d11_4.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

#include <atomic>
#include <memory>

#include "common.h"
#include "gpu.h"
#include "layout.h"

/** Pode ter mais de um dono (o codificador e as imagens): a textura volta para a fila da captura quando o ultimo solta. */
struct CapturedFrame {
    winrt::Windows::Graphics::Capture::Direct3D11CaptureFrame frame{ nullptr };
    winrt::com_ptr<ID3D11Texture2D> texture;
    Size content;        // a parte da textura que vale (a janela pode ser menor que ela)
    Hns composed = 0;    // hora da imagem, regular como o monitor (pode ser uns ms no futuro: e quando ela aparece na tela)
    Hns arrived = 0;     // hora em que a captura avisou

    explicit operator bool() const { return texture != nullptr; }
    void Release();
};

class Capture {
public:
    Event arrived;                               // tem quadro novo
    ~Capture();
    /**
     * `minInterval`: menor intervalo que interessa, para o Windows nem preparar o resto (24H2 ou mais novo). `extra`: quadros que
     * podem ficar presos alem dos do codificador.
     */
    void Open(const Gpu& gpu, HMONITOR monitor, HWND window, Hns minInterval, int extra);
    void Close();
    Size SourceSize() const { return source_; }
    /** Fica so com o quadro mais novo; devolve quantos chegaram. */
    UINT Latest(CapturedFrame& out);
    bool Closed() const { return signals_->closed; }
    bool BorderOff() const { return borderOff_; }
    bool Throttled() const { return throttled_; }

private:
    /** O que os avisos do Windows (de outra thread) tocam: vive enquanto algum aviso ainda puder rodar. */
    struct Signals {
        std::atomic<bool> closed{ false };
        std::atomic<Hns> time{ 0 };
    };
    void FitPool(Size content);

    std::shared_ptr<Signals> signals_ = std::make_shared<Signals>();
    winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice device_{ nullptr };
    winrt::Windows::Graphics::Capture::GraphicsCaptureItem item_{ nullptr };
    winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool pool_{ nullptr };
    winrt::Windows::Graphics::Capture::GraphicsCaptureSession session_{ nullptr };
    winrt::event_token frameToken_{}, closedToken_{};
    Size source_;
    Size poolSize_;
    int buffers_ = 0;
    bool borderOff_ = false;
    bool throttled_ = false;
};
