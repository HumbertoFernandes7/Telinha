// SPDX-License-Identifier: GPL-3.0-or-later
#include "encoder.h"

#include <codecapi.h>

#include <mutex>

#include "json.h"

namespace {

constexpr UINT32 kGop = 60 * 60 * 10;   // quadro-chave so a pedido (e um a cada 10 min, por garantia)
constexpr UINT kBufferMs = 100;         // quanto um quadro pesado pode passar da media antes de a taxa apertar

}  // namespace

winrt::com_ptr<IMFActivate> FindHevcEncoder(LUID luid) {
    winrt::com_ptr<IMFAttributes> where;
    Check(MFCreateAttributes(where.put(), 1), "encoder-find");
    Check(where->SetBlob(MFT_ENUM_ADAPTER_LUID, reinterpret_cast<const UINT8*>(&luid), sizeof(luid)), "encoder-find");
    const MFT_REGISTER_TYPE_INFO input = { MFMediaType_Video, MFVideoFormat_NV12 };
    const MFT_REGISTER_TYPE_INFO output = { MFMediaType_Video, MFVideoFormat_HEVC };
    IMFActivate** list = nullptr;
    UINT32 count = 0;
    winrt::com_ptr<IMFActivate> first;
    if (FAILED(MFTEnum2(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, &input, &output, where.get(), &list, &count)))
        return first;
    for (UINT32 i = 0; i < count; i++) {
        if (!first) first.copy_from(list[i]);
        list[i]->Release();
    }
    CoTaskMemFree(list);
    return first;
}

/** Recebe os avisos do codificador (nas threads do Media Foundation) e so conta: quem trabalha e a thread principal. */
class MftEvents : public winrt::implements<MftEvents, IMFAsyncCallback> {
public:
    MftEvents(winrt::com_ptr<IMFMediaEventGenerator> source, HANDLE signal) : source_(std::move(source)), signal_(signal) { }

    HRESULT Listen() { return source_->BeginGetEvent(this, nullptr); }
    void Stop() {
        const std::lock_guard lock(mutex_);
        stopped_ = true;
    }
    bool Wants() {
        const std::lock_guard lock(mutex_);
        return wanted_ > 0;
    }
    bool TakeWanted() { return Take(wanted_); }
    bool TakeReady() { return Take(ready_); }
    HRESULT Status() {
        const std::lock_guard lock(mutex_);
        return status_;
    }

    STDMETHODIMP GetParameters(DWORD*, DWORD*) noexcept override { return E_NOTIMPL; }
    STDMETHODIMP Invoke(IMFAsyncResult* result) noexcept override {
        winrt::com_ptr<IMFMediaEvent> event;
        MediaEventType type = MEUnknown;
        HRESULT hr = source_->EndGetEvent(result, event.put());
        if (SUCCEEDED(hr)) hr = event->GetType(&type);
        const std::lock_guard lock(mutex_);
        if (stopped_) return S_OK;
        if (type == METransformNeedInput) wanted_++;
        if (type == METransformHaveOutput) ready_++;
        if (type == MEError) event->GetStatus(&hr);
        if (SUCCEEDED(hr)) hr = source_->BeginGetEvent(this, nullptr);
        if (FAILED(hr)) status_ = hr;
        SetEvent(signal_);
        return S_OK;
    }

private:
    bool Take(int& counter) {
        const std::lock_guard lock(mutex_);
        if (counter <= 0) return false;
        counter--;
        return true;
    }

    std::mutex mutex_;
    winrt::com_ptr<IMFMediaEventGenerator> source_;
    HANDLE signal_;
    int wanted_ = 0;
    int ready_ = 0;
    HRESULT status_ = S_OK;
    bool stopped_ = false;
};

Encoder::Encoder(HANDLE signal) : signal_(signal) { }

Encoder::~Encoder() { Close(); }

bool Encoder::Set(const GUID& key, const char* name, VARIANT& value) {
    if (codec_ && SUCCEEDED(codec_->SetValue(&key, &value))) return true;
    if (refused_.find(name) == std::string::npos) refused_.append(refused_.empty() ? "" : " ").append(name);
    return false;
}

bool Encoder::SetNumber(const GUID& key, const char* name, UINT32 value) {
    VARIANT v = {};
    v.vt = VT_UI4;
    v.ulVal = value;
    return Set(key, name, v);
}

void Encoder::SetBitrate(UINT kbps) {
    SetNumber(CODECAPI_AVEncCommonBufferSize, "bufferSize", kbps * kBufferMs / 8);
    SetNumber(CODECAPI_AVEncCommonMeanBitRate, "bitrate", kbps * 1000);
}

void Encoder::SetTypes(const EncoderConfig& config) {
    const auto video = [&](const GUID& format) {
        winrt::com_ptr<IMFMediaType> type;
        Check(MFCreateMediaType(type.put()), "encoder-type");
        Check(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "encoder-type");
        Check(type->SetGUID(MF_MT_SUBTYPE, format), "encoder-type");
        Check(MFSetAttributeSize(type.get(), MF_MT_FRAME_SIZE, config.size.w, config.size.h), "encoder-type");
        Check(MFSetAttributeRatio(type.get(), MF_MT_FRAME_RATE, config.fps, 1), "encoder-type");
        Check(MFSetAttributeRatio(type.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1), "encoder-type");
        Check(type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive), "encoder-type");
        Check(type->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709), "encoder-type");
        Check(type->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709), "encoder-type");
        Check(type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709), "encoder-type");
        Check(type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235), "encoder-type");
        return type;
    };
    const auto output = video(MFVideoFormat_HEVC);
    Check(output->SetUINT32(MF_MT_AVG_BITRATE, config.kbps * 1000), "encoder-type");
    Check(output->SetUINT32(MF_MT_VIDEO_PROFILE, eAVEncH265VProfile_Main_420_8), "encoder-type");
    Check(transform_->SetOutputType(outputId_, output.get(), 0), "encoder-output-type");
    Check(transform_->SetInputType(inputId_, video(MFVideoFormat_NV12).get(), 0), "encoder-input-type");
}

void Encoder::Open(const Gpu& gpu, const EncoderConfig& config) {
    Close();
    refused_.clear();
    const auto activate = FindHevcEncoder(gpu.luid);
    if (!activate) throw StageError{ "no-hevc", MF_E_TOPO_CODEC_NOT_FOUND };
    wchar_t name[128] = {};
    if (SUCCEEDED(activate->GetString(MFT_FRIENDLY_NAME_Attribute, name, ARRAYSIZE(name), nullptr))) name_ = Utf8(name);
    Check(activate->ActivateObject(IID_PPV_ARGS(transform_.put())), "encoder-open");

    winrt::com_ptr<IMFAttributes> attributes;
    Check(transform_->GetAttributes(attributes.put()), "encoder-open");
    Check(attributes->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE), "encoder-open");
    attributes->SetUINT32(MF_LOW_LATENCY, TRUE);

    const HRESULT ids = transform_->GetStreamIDs(1, &inputId_, 1, &outputId_);
    if (ids == E_NOTIMPL) inputId_ = outputId_ = 0;
    else Check(ids, "encoder-open");

    UINT token = 0;
    manager_ = nullptr;
    Check(MFCreateDXGIDeviceManager(&token, manager_.put()), "encoder-device");
    Check(manager_->ResetDevice(gpu.device.get(), token), "encoder-device");
    Check(transform_->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(manager_.get())), "encoder-device");

    codec_ = transform_.try_as<ICodecAPI>();
    SetNumber(CODECAPI_AVEncCommonRateControlMode, "rateControl", eAVEncCommonRateControlMode_CBR);
    SetBitrate(config.kbps);
    VARIANT yes = {};
    yes.vt = VT_BOOL;
    yes.boolVal = VARIANT_TRUE;
    Set(CODECAPI_AVLowLatencyMode, "lowLatency", yes);
    SetNumber(CODECAPI_AVEncMPVDefaultBPictureCount, "bFrames", 0);
    SetNumber(CODECAPI_AVEncMPVGOPSize, "gop", kGop);
    SetNumber(CODECAPI_AVEncCommonQualityVsSpeed, "speed", config.speed);
    SetTypes(config);

    events_ = winrt::make_self<MftEvents>(transform_.as<IMFMediaEventGenerator>(), signal_);
    Check(transform_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0), "encoder-start");
    Check(transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0), "encoder-start");
    Check(transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0), "encoder-start");
    Check(events_->Listen(), "encoder-start");
    started_ = false;
}

void Encoder::Close() {
    if (!transform_) return;
    if (events_) events_->Stop();
    transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
    transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
    transform_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    if (const auto shutdown = transform_.try_as<IMFShutdown>()) shutdown->Shutdown();
    events_ = nullptr;
    codec_ = nullptr;
    transform_ = nullptr;
    manager_ = nullptr;
}

bool Encoder::Wants() const { return events_ && events_->Wants(); }

void Encoder::Submit(IMFSample* sample, bool key) {
    if (!events_->TakeWanted()) throw StageError{ "encoder-input", MF_E_NOTACCEPTING };
    // recusado, quem entra no meio da live ficaria sem imagem para sempre e sem aviso: melhor parar com o motivo
    if (key && started_ && !SetNumber(CODECAPI_AVEncVideoForceKeyFrame, "forceKey", 1)) throw StageError{ "encoder-key", E_FAIL };
    started_ = true;
    Check(transform_->ProcessInput(inputId_, sample, 0), "encoder-input");
}

void Encoder::Collect(const Sink& sink) {
    while (events_ && events_->TakeReady()) Deliver(sink);
    if (events_) Check(events_->Status(), "encoder");
}

void Encoder::Deliver(const Sink& sink) {
    MFT_OUTPUT_STREAM_INFO info = {};
    Check(transform_->GetOutputStreamInfo(outputId_, &info), "encoder-output");
    MFT_OUTPUT_DATA_BUFFER out = {};
    out.dwStreamID = outputId_;
    winrt::com_ptr<IMFSample> sample;
    if (!(info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES))) {
        winrt::com_ptr<IMFMediaBuffer> memory;
        Check(MFCreateSample(sample.put()), "encoder-output");
        Check(MFCreateMemoryBuffer(info.cbSize, memory.put()), "encoder-output");
        Check(sample->AddBuffer(memory.get()), "encoder-output");
        out.pSample = sample.get();
    }

    DWORD status = 0;
    const HRESULT hr = transform_->ProcessOutput(0, 1, &out, &status);
    if (out.pEvents) out.pEvents->Release();
    if (out.pSample && out.pSample != sample.get()) sample.attach(out.pSample);
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {   // o codificador detalhou o formato de saida: aceita e segue (ele avisa de novo)
        winrt::com_ptr<IMFMediaType> type;
        Check(transform_->GetOutputAvailableType(outputId_, 0, type.put()), "encoder-output-type");
        Check(transform_->SetOutputType(outputId_, type.get(), 0), "encoder-output-type");
        return;
    }
    Check(hr, "encoder-output");

    LONGLONG time = 0;
    if (FAILED(sample->GetSampleTime(&time))) time = -1;
    winrt::com_ptr<IMFMediaBuffer> buffer;
    BYTE* data = nullptr;
    DWORD length = 0;
    Check(sample->ConvertToContiguousBuffer(buffer.put()), "encoder-output");
    Check(buffer->Lock(&data, nullptr, &length), "encoder-output");
    sink(data, length, time);
    buffer->Unlock();
}
