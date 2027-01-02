// SPDX-License-Identifier: GPL-3.0-or-later
#include "images.h"

#include <algorithm>
#include <string>

#include "json.h"

namespace {
constexpr size_t kSlots = 6;
constexpr UINT kShared = D3D11_RESOURCE_MISC_SHARED | D3D11_RESOURCE_MISC_SHARED_NTHANDLE;   // sem trava: com ela o Chromium espera para sempre
}  // namespace

void Images::Open(const Gpu& gpu, Size canvas, UINT fps, Hns refresh, DWORD target) {
    gpu_ = gpu;
    painter_.emplace(gpu, canvas);
    pacer_.emplace(fps, refresh);
    context_ = gpu.context.as<ID3D11DeviceContext4>();
    Check(gpu.device.as<ID3D11Device5>()->CreateFence(0, D3D11_FENCE_FLAG_NONE, IID_PPV_ARGS(fence_.put())), "images");
    target_.attach(OpenProcess(PROCESS_DUP_HANDLE, FALSE, target));
    if (!target_) throw StageError{ "images", LastError() };
}

void Images::Close() {
    Switch(false);
    latest_ = {};
}

void Images::CloseRemote() {
    for (Slot& s : slots_)
        if (const HANDLE remote = std::exchange(s.remote, nullptr)) DuplicateHandle(target_.get(), remote, nullptr, nullptr, 0, FALSE, DUPLICATE_CLOSE_SOURCE);
}

void Images::Switch(bool on) {
    CloseRemote();
    drawing_.clear();
    slots_.clear();
    last_ = -1;
    due_ = false;
    if (!on) return;

    set_++;
    std::string handles;
    for (size_t i = 0; i < kSlots; i++) {
        Slot& s = slots_.emplace_back();
        s.image = painter_->Create(kShared);
        winrt::handle shared;
        Check(s.image.texture.as<IDXGIResource1>()->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, shared.put()),
            "images");
        if (!DuplicateHandle(GetCurrentProcess(), shared.get(), target_.get(), &s.remote, 0, FALSE, DUPLICATE_SAME_ACCESS)) throw StageError{ "images", LastError() };
        handles += (i ? "," : "") + std::to_string(reinterpret_cast<intptr_t>(s.remote));
    }
    const Size canvas = painter_->Canvas();
    JsonLine("textures").Int("set", static_cast<long long>(set_)).Str("handles", handles).Int("w", canvas.w).Int("h", canvas.h)
        .Int("vendor", gpu_.vendorId).Int("device", gpu_.deviceId).Send();
    if (!latest_) return;
    latest_.composed = latest_.arrived = Now();   // a tela pode estar parada ha minutos: com a hora velha, ela pareceria atrasada por tudo isso
    fresh_ = true;
}

void Images::Take(const CapturedFrame& frame) {
    if (due_) stats_.dropped++;
    latest_ = frame;
    fresh_ = true;
    due_ = false;
}

void Images::Free(unsigned long long set, unsigned long long i) {
    if (set != set_ || i >= slots_.size() || slots_[i].state != State::out) {
        stats_.refused++;
        return;
    }
    slots_[i].state = State::free;
    slots_[i].freed = Now();
}

void Images::Pump() {
    while (!drawing_.empty() && fence_->GetCompletedValue() >= drawing_.front().fence) {
        Send(drawing_.front().slot, drawing_.front().time);
        drawing_.pop_front();
    }
    if (!On()) return;
    const Hns now = Now();
    if (!fresh_) {   // tela parada: a ultima de novo, se a textura dela ja voltou
        if (last_ < 0 || !drawing_.empty() || slots_[static_cast<size_t>(last_)].state != State::free || !repeater_.Due(now)) return;
        Send(static_cast<size_t>(last_), now);
        pace.In(repeater_.Sent(now, true));
        return;
    }
    if (!due_) {
        const Hns hold = pacer_->Hold(latest_.composed);
        if (const Hns wait = latest_.arrived + hold - now; hold && wait > 0) return pace.In(wait);
        pacer_->Took(latest_.composed);
        due_ = true;
    }
    // sem textura ela espera uma voltar, mas so ate a captura trazer outra: quem espera e sempre a mais nova
    if (drawing_.size() >= kMaxDrawing) return;
    int free = -1;
    for (size_t i = 0; i < slots_.size(); i++)   // a que voltou ha mais tempo
        if (slots_[i].state == State::free && (free < 0 || slots_[i].freed < slots_[static_cast<size_t>(free)].freed)) free = static_cast<int>(i);
    if (free < 0) return;
    Draw(static_cast<size_t>(free));
    pace.In(repeater_.Sent(now, false));
}

void Images::Draw(size_t i) {
    painter_->Draw(latest_, slots_[i].image);
    Check(context_->Signal(fence_.get(), ++fenceValue_), "images");
    context_->Flush();
    Check(fence_->SetEventOnCompletion(fenceValue_, drawn.get()), "images");
    slots_[i].state = State::drawing;
    drawing_.push_back({ latest_, i, latest_.composed, fenceValue_ });
    fresh_ = due_ = false;
}

/** Daqui ate o "free", ninguem toca nesta textura. */
void Images::Send(size_t i, Hns time) {
    slots_[i].state = State::out;
    last_ = static_cast<int>(i);
    lastTime_ = std::max(time, lastTime_ + kHnsPerMs);   // sempre para a frente, como no codificador
    JsonLine("image").Int("set", static_cast<long long>(set_)).Int("i", static_cast<long long>(i)).Int("n", count_++).Int("at", lastTime_ / 10).Send();
    stats_.sent++;
}

UINT Images::Out() const {
    return static_cast<UINT>(std::count_if(slots_.begin(), slots_.end(), [](const Slot& s) { return s.state == State::out; }));
}

ImageStats Images::TakeStats() {
    stats_.out = Out();
    return std::exchange(stats_, {});
}
