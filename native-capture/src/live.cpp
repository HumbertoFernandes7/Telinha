// SPDX-License-Identifier: GPL-3.0-or-later
#include "live.h"

#include <algorithm>

#include "json.h"

namespace {

constexpr size_t kMaxInFlight = 2;                     // mais que isso so soma atraso
constexpr Hns kSettle = kHnsPerSecond / 2;             // a janela parou de mudar de tamanho: hora de avisar
constexpr DWORD kFlushMs = 500;                        // no fim: o que ainda falta sair do codificador, ou voltar de quem recebe
constexpr Hns kMinStep = kHnsPerMs;                    // entre dois quadros: menos que isso da a mesma hora no RTP (90 kHz)
constexpr int kMaxSilentTicks = 4;                     // segundos com quadro esperando e nada saindo

/**
 * Intervalo do monitor mais rapido ligado. O Windows monta as imagens no ritmo dele, ate as de uma janela que esta num
 * monitor de 60 Hz (medido: janela no de 60 Hz com o principal em 240 Hz, quadros em multiplos de 4,2 ms).
 */
Hns FastestRefresh() {
    DWORD hz = 0;
    DISPLAY_DEVICEW device = {};
    device.cb = sizeof(device);
    for (DWORD i = 0; EnumDisplayDevicesW(nullptr, i, &device, 0); i++) {
        DEVMODEW mode = {};
        mode.dmSize = sizeof(mode);
        if ((device.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) && EnumDisplaySettingsW(device.DeviceName, ENUM_CURRENT_SETTINGS, &mode))
            hz = std::max(hz, mode.dmDisplayFrequency);
    }
    return kHnsPerSecond / (hz > 1 ? hz : 60);   // 0 e 1 querem dizer "o padrao da placa"
}

}  // namespace

void Live::Open() {
    const HMONITOR monitor = options_.monitor ? options_.monitor : MonitorFromWindow(options_.window, MONITOR_DEFAULTTONEAREST);
    const Hns refresh = FastestRefresh();
    const bool encodes = options_.server || !options_.images;
    pacer_.emplace(options_.fps, refresh);
    gpu_.Open(monitor, encodes);
    if (encodes) converter_.emplace(gpu_, canvas_, encoderSignal_.get());
    if (options_.images) images_.Open(gpu_, canvas_, options_.fps, refresh, options_.images);

    if (!options_.out.empty()) {
        file_.attach(CreateFileW(options_.out.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (!file_) throw StageError{ "out", LastError() };
    }

    capture_.Open(gpu_, options_.monitor, options_.window, options_.throttle ? CaptureInterval(options_.fps, refresh) : kHnsPerMs,
        options_.images ? static_cast<int>(Images::kMaxDrawing) : 0);
    lastSource_ = capture_.SourceSize();
    if (encodes) encoder_.Open(gpu_, { canvas_, options_.fps, options_.kbps, options_.speed });

    JsonLine("ready").Str("gpu", gpu_.name).Str("encoder", encoder_.Name()).Str("encoderRefused", encoder_.Refused())
        .Int("srcW", lastSource_.w).Int("srcH", lastSource_.h)
        .Int("w", canvas_.w).Int("h", canvas_.h)
        .Int("fps", options_.fps).Int("kbps", options_.kbps).Num("monitorHz", static_cast<double>(kHnsPerSecond) / static_cast<double>(refresh), 0)
        .Int("borderOff", capture_.BorderOff()).Int("throttled", capture_.Throttled()).Str("gpuClass", GpuPriority())
        .Send();
    if (options_.server) link_.emplace(networkSignal_.get(), options_.kbps).Open(options_.stun);
}

void Live::Run() {
    control_.Start();
    Open();
    const char* reason = gpu_.Watch([this] { return Loop(); });
    // o que ja estava na placa termina de sair
    const Hns limit = Now() + kFlushMs * kHnsPerMs;
    while (!inFlight_.empty() && Now() < limit) {
        WaitForSingleObject(encoderSignal_.get(), 50);
        CollectOutput();
    }
    // o aviso sai antes de fechar: se o driver travar no fechamento, quem abriu ja sabe o motivo e encerra o processo
    if (options_.stats) stats_.SendTotal(reason);
    else JsonLine("end").Str("reason", reason).Send();
    pending_.Release();
    while (!inFlight_.empty()) DropOldest();
    images_.Close();
    capture_.Close();
    encoder_.Close();
}

const char* Live::Loop() {
    // o TCHAU sai em qualquer fim, tambem no erro, e antes de fechar a placa, que pode travar. E nada nosso fica no outro processo
    const struct Goodbye {
        Live& live;
        ~Goodbye() {
            if (live.link_) live.link_->Close();
            live.CloseImages();
        }
    } goodbye{ *this };

    winrt::handle parent;
    if (options_.parent) {
        parent.attach(OpenProcess(SYNCHRONIZE, FALSE, options_.parent));
        if (!parent) return "parent-gone";
    }
    const Hns deadline = options_.seconds > 0 ? Now() + static_cast<Hns>(options_.seconds * kHnsPerSecond) : 0;
    tick_.Every(1000);
    if (!link_ && !options_.images) KeepAwake(true);   // pelo servidor ou nas imagens, so enquanto alguem recebe

    enum : DWORD { kStop, kEncoder, kFrame, kPace, kCommand, kNetwork, kImageDrawn, kImagePace, kTick, kParent };
    const HANDLE waits[] = { control_.stop.get(), encoderSignal_.get(), capture_.arrived.get(), pace_.get(), control_.changed.get(), networkSignal_.get(),
        images_.drawn.get(), images_.pace.get(), tick_.get(), parent.get() };
    const DWORD count = parent ? kParent + 1 : kParent;
    for (;;) {
        const DWORD woke = WaitForMultipleObjects(count, waits, FALSE, INFINITE) - WAIT_OBJECT_0;
        switch (woke) {
        case kStop: return "stop";
        case kParent: return "parent-gone";
        case kEncoder: CollectOutput(); break;
        case kFrame: TakeFrames(); break;
        case kCommand: ApplyCommands(); break;
        case kNetwork:
            if (const char* reason = ApplyNetwork()) return reason;
            break;
        case kPace:
        case kImageDrawn:
        case kImagePace: break;
        case kTick:
            CheckEncoder();
            ReportSize();
            if (options_.stats) {
                const NetStats net = link_ ? link_->TakeStats() : NetStats{};
                const ImageStats images = images_.TakeStats();
                if (!stats_.SendSecond(canvas_, GpuPriority(), link_ ? &net : nullptr, options_.images ? &images : nullptr)) return "stdout-closed";
            }
            if (deadline && Now() >= deadline) return "seconds";
            break;
        default: throw StageError{ "wait", LastError() };
        }
        if (outputBroken_) return "out-closed";
        if (!SourceAlive()) return "source-closed";
        Pump();
        images_.Pump();
    }
}

bool Live::SourceAlive() const {
    // o aviso do Windows pode falhar: confere tambem na mao (a volta do laco acontece no minimo uma vez por segundo)
    return !capture_.Closed() && (!options_.window || IsWindow(options_.window));
}

/** Uma vez por segundo: a placa sumiu, ou o codificador tem quadro na mao e nao entrega nada (ha driver que para sem dar erro). */
void Live::CheckEncoder() {
    Check(gpu_.device->GetDeviceRemovedReason(), "gpu-lost");
    const bool waiting = !Held() && (pending_ || !inFlight_.empty());
    silentTicks_ = waiting && !delivered_ ? silentTicks_ + 1 : 0;
    delivered_ = false;
    if (silentTicks_ >= kMaxSilentTicks) throw StageError{ "encoder-stuck", HRESULT_FROM_WIN32(ERROR_TIMEOUT) };
}

void Live::ApplyCommands() {
    for (const char* why : control_.TakeRefused()) SendError("command", E_INVALIDARG, why);
    if (control_.keyframe.exchange(false)) key_ = true;
    if (const UINT kbps = control_.kbps.exchange(0)) SetRate(link_ ? link_->Want(kbps) : kbps);
    if (const auto session = control_.TakeConnect()) {
        if (link_) link_->Connect(*session);
        else SendError("command", E_INVALIDARG, "connect sem --server");
    }
    FreeImages();   // antes do "images", que troca o conjunto
    if (const int on = control_.images.exchange(-1); on >= 0) SwitchImages(on != 0);
}

void Live::FreeImages() {
    for (const Freed& f : control_.TakeFreed()) images_.Free(f.set, f.i);
}

void Live::SwitchImages(bool on) {
    if (!options_.images) {
        SendError("command", E_INVALIDARG, "images sem --images");
        return;
    }
    try {
        images_.Switch(on);
    } catch (const StageError& e) {   // so as imagens ficam desligadas: quem assiste pelo servidor nem percebe
        images_.Switch(false);
        SendError("command", e.hr, "images: " + HrText(e.hr));
    }
    StayAwake();
}

/**
 * O fim das imagens. Se fomos nos que acabamos (a fonte fechou, erro), quem recebe ainda pode ter imagem na fila para importar, e com o
 * handle fechado isso derrubaria o video dele: espera um pouco as texturas voltarem. Quem manda parar ja deixou de importar.
 */
void Live::CloseImages() {
    const HANDLE waits[] = { control_.stop.get(), control_.changed.get() };
    const Hns limit = Now() + kFlushMs * kHnsPerMs;
    while (images_.Out() && Now() < limit && WaitForMultipleObjects(2, waits, FALSE, 50) != WAIT_OBJECT_0) FreeImages();
    images_.CloseRemote();
}

/** Com --images, o PC fica acordado enquanto alguem recebe, por um caminho ou pelo outro. */
void Live::StayAwake() const {
    if (options_.images) KeepAwake(images_.On() || (link_ && link_->Sending()));
}

void Live::SetRate(UINT kbps) {
    encoder_.SetBitrate(kbps);
    JsonLine("bitrate").Int("kbps", kbps).Send();
}

const char* Live::ApplyNetwork() {
    const Link::News news = link_->Update();
    StayAwake();
    if (news.key) key_ = true;
    // a imagem que esperava pode ter muitos segundos: com a hora velha, a proxima pareceria atrasada por tudo isso para quem assiste
    if (news.started && pending_) pending_.composed = pending_.arrived = Now();
    if (news.kbps) SetRate(news.kbps);
    return news.end;
}

void Live::TakeFrames() {
    const bool waiting = static_cast<bool>(pending_);
    const UINT count = capture_.Latest(pending_);
    if (!count) return;
    if (options_.images) images_.Take(pending_);
    if (!converter_) pending_.Release();
    stats_.Captured(count);
    stats_.Skipped(count - 1 + (waiting ? 1 : 0));
    const Size source = capture_.SourceSize();
    if (source == lastSource_) return;
    lastSource_ = source;
    sourceChanged_ = Now();
}

/** Uma vez por segundo: a fonte mudou de tamanho e parou. So avisa: o encaixe ja mudou na primeira imagem do tamanho novo. */
void Live::ReportSize() {
    if (!sourceChanged_ || Now() - sourceChanged_ < kSettle) return;
    sourceChanged_ = 0;
    JsonLine("size").Int("srcW", lastSource_.w).Int("srcH", lastSource_.h).Int("w", canvas_.w).Int("h", canvas_.h).Send();
}

void Live::Pump() {
    if (Held()) return;
    if (!pending_) {
        if (!converter_->HasImage() || (!key_ && !repeater_.Due(Now()))) return;
        // tela parada: refaz a ultima imagem. Nunca com ela ainda no codificador; mas se ele a soltou sem entregar nada (pulou,
        // para caber na taxa), so a repeticao tira essa vaga da fila
        const bool free = inFlight_.empty() || (inFlight_.size() < kMaxInFlight && converter_->Released());
        if (free && encoder_.Wants()) Encode(true);
        return;
    }
    if (const Hns hold = pacer_->Hold(pending_.composed)) {
        const Hns wait = pending_.arrived + hold - Now();
        if (wait > 0) {
            pace_.In(wait);
            return;
        }
    }
    if (!encoder_.Wants() || inFlight_.size() >= kMaxInFlight || !converter_->Draw(pending_)) return;
    Encode(false);
}

void Live::Encode(bool repeat) {
    const Hns now = Now();
    const Hns composed = repeat ? now : pending_.composed;
    const Hns time = std::max(composed, lastTime_ + kMinStep);
    lastTime_ = time;
    const auto sample = converter_->Sample(time, kHnsPerSecond / options_.fps);
    encoder_.Submit(sample.get(), key_);
    key_ = false;
    inFlight_.push_back({ {}, time, composed, repeat ? now : pending_.arrived, now, repeat });
    pace_.In(repeater_.Sent(now, repeat));
    if (repeat) return;
    pacer_->Took(composed);
    std::swap(inFlight_.back().source, pending_);
}

void Live::DropOldest() {
    inFlight_.front().source.Release();
    inFlight_.pop_front();
}

void Live::CollectOutput() {
    encoder_.Collect([this](const BYTE* data, size_t size, Hns time) {
        delivered_ = true;
        bool key = false;
        const auto& prefix = parameters_.Inspect(data, size, key);
        if (!prefix.empty()) Write(prefix.data(), prefix.size());
        Write(data, size);
        // o codificador pode pular um quadro para caber na taxa: sem isto ele ocuparia a vaga para sempre
        while (inFlight_.size() > 1 && inFlight_[1].time <= time + kMinStep / 2) {
            DropOldest();
            stats_.Skipped(1);
        }
        if (inFlight_.empty()) return;
        const InFlight& f = inFlight_.front();
        stats_.Encoded(f.composed, f.arrived, f.submitted, Now(), size + prefix.size(), key, f.repeated);
        if (link_) link_->Send(prefix, { data, size }, f.time, key);
        DropOldest();
    });
}

void Live::Write(const BYTE* data, size_t size) {
    DWORD written = 0;
    if (file_ && (!WriteFile(file_.get(), data, static_cast<DWORD>(size), &written, nullptr) || written != size)) outputBroken_ = true;
}
