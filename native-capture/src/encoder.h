// SPDX-License-Identifier: GPL-3.0-or-later
// Codificador H.265 da propria placa, pelo Media Foundation (NVIDIA, AMD e Intel sem SDK de fabricante). Assincrono: ele
// avisa por evento quando quer um quadro e quando tem um pronto.
#pragma once

#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include <strmif.h>   // ICodecAPI

#include <functional>
#include <string>

#include "common.h"
#include "gpu.h"
#include "layout.h"

/** O codificador H.265 de hardware daquela placa, ou vazio. Exige MFStartup. */
winrt::com_ptr<IMFActivate> FindHevcEncoder(LUID luid);

struct EncoderConfig {
    Size size;
    UINT fps = 60;
    UINT kbps = 12000;
    // 0 = o mais leve. Medido na RTX 3070 em 1080p60, 15 Mbps, cena pesada: 0, 33 e 66 deram a mesma imagem (33,2 dB) usando
    // 8%, 16% e 22% do codificador da placa; 100 usou 44% e levou 7,8 ms por quadro, contra 1,7 ms do 0.
    UINT speed = 0;
};

class MftEvents;

class Encoder {
public:
    /** Um quadro pronto; `data` so vale durante a chamada. `time` = a hora que foi no Submit (-1 = o codificador nao disse). */
    using Sink = std::function<void(const BYTE* data, size_t size, Hns time)>;

    /** `signal`: avisado a cada evento do codificador. */
    explicit Encoder(HANDLE signal);
    ~Encoder();
    Encoder(const Encoder&) = delete;
    Encoder& operator=(const Encoder&) = delete;

    void Open(const Gpu& gpu, const EncoderConfig& config);
    void Close();

    /** O codificador pediu quadro. */
    bool Wants() const;
    /** `key` = sai como quadro-chave (o primeiro depois do Open sempre e). */
    void Submit(IMFSample* sample, bool key);
    /** Entrega os quadros prontos ao `sink`. Lanca StageError se o codificador parou. */
    void Collect(const Sink& sink);
    void SetBitrate(UINT kbps);

    const std::string& Name() const { return name_; }
    /** Ajustes que este codificador nao tem (diagnostico). */
    const std::string& Refused() const { return refused_; }

private:
    bool Set(const GUID& key, const char* name, VARIANT& value);
    bool SetNumber(const GUID& key, const char* name, UINT32 value);
    void SetTypes(const EncoderConfig& config);
    void Deliver(const Sink& sink);

    HANDLE signal_;
    winrt::com_ptr<IMFDXGIDeviceManager> manager_;
    winrt::com_ptr<IMFTransform> transform_;
    winrt::com_ptr<ICodecAPI> codec_;
    winrt::com_ptr<MftEvents> events_;
    DWORD inputId_ = 0, outputId_ = 0;
    bool started_ = false;   // ja recebeu o primeiro quadro
    std::string name_, refused_;
};
