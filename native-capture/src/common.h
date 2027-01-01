/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O que todos os arquivos do telinha-live.exe usam: Windows, C++/WinRT, erro com etapa e o relogio.
#pragma once

#include <windows.h>
#include <unknwn.h>

#include <winrt/base.h>

#include <cstdint>

/** Erro com a etapa em que aconteceu: vira {"ev":"error","stage":...,"hr":...} no principal. */
struct StageError {
    const char* stage;
    HRESULT hr;
};

inline void Check(HRESULT hr, const char* stage) {
    if (FAILED(hr)) throw StageError{ stage, hr };
}

inline HRESULT LastError() {
    const DWORD err = GetLastError();
    return HRESULT_FROM_WIN32(err ? err : ERROR_GEN_FAILURE);
}

/** Tempo em passos de 100 ns, no mesmo relogio do SystemRelativeTime da captura (QPC). */
using Hns = long long;
constexpr Hns kHnsPerSecond = 10'000'000;
constexpr Hns kHnsPerMs = 10'000;

inline Hns Now() {
    static const LONGLONG freq = [] {
        LARGE_INTEGER f;
        QueryPerformanceFrequency(&f);
        return f.QuadPart;
    }();
    LARGE_INTEGER t;
    QueryPerformanceCounter(&t);
    return (t.QuadPart / freq) * kHnsPerSecond + (t.QuadPart % freq) * kHnsPerSecond / freq;
}

inline double Ms(Hns t) { return static_cast<double>(t) / kHnsPerMs; }

/**
 * Sem ninguem no teclado o Windows apagaria a tela ou suspenderia o PC no meio da live. Vale para a thread que chama, enquanto ela
 * viver.
 */
inline void KeepAwake(bool on) { SetThreadExecutionState(ES_CONTINUOUS | (on ? ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED : 0)); }

/** Evento do Windows que se fecha sozinho. Auto-reset: cada aviso acorda uma vez. */
class Event {
public:
    explicit Event(bool manual = false) : handle_(CreateEventW(nullptr, manual, FALSE, nullptr)) {
        if (!handle_) throw StageError{ "event", LastError() };
    }
    HANDLE get() const { return handle_.get(); }
    void Set() const { SetEvent(handle_.get()); }

private:
    winrt::handle handle_;
};

/**
 * Temporizador de alta resolucao. Nao depende do relogio do sistema (15,6 ms, ou 31 ms quando o Windows decide poupar
 * energia): e o unico jeito de esperar 5 ms e acordar em 5 ms com o programa em segundo plano.
 */
class WaitTimer {
public:
    WaitTimer() : handle_(CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS)) {
        // Windows 10 1803 ou mais novo; antes disso o comum serve (a captura sem borda exige bem mais novo que isso)
        if (!handle_) handle_.attach(CreateWaitableTimerExW(nullptr, nullptr, 0, TIMER_ALL_ACCESS));
        if (!handle_) throw StageError{ "timer", LastError() };
    }
    HANDLE get() const { return handle_.get(); }
    void In(Hns delay) const { Arm(delay, 0); }
    void Every(LONG ms) const { Arm(ms * kHnsPerMs, ms); }

private:
    void Arm(Hns delay, LONG periodMs) const {
        LARGE_INTEGER due;
        due.QuadPart = -(delay > 1 ? delay : 1);
        SetWaitableTimer(handle_.get(), &due, periodMs, nullptr, nullptr, FALSE);
    }

    winrt::handle handle_;
};
