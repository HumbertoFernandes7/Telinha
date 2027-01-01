// SPDX-License-Identifier: GPL-3.0-or-later
#include "control.h"

#include "json.h"

namespace {
constexpr size_t kMaxLine = 64 * 1024;   // linha maior que isso e lixo: corta
constexpr DWORD kGraceMs = 3000;         // o fim normal leva menos de 1 s
}

void Control::Start() {
    const winrt::handle thread{ CreateThread(nullptr, 64 * 1024, Reader, this, STACK_SIZE_PARAM_IS_A_RESERVATION, nullptr) };
    if (!thread) throw StageError{ "stdin", LastError() };
}

DWORD WINAPI Control::Reader(LPVOID arg) {
    auto& self = *static_cast<Control*>(arg);
    const HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    if (in && in != INVALID_HANDLE_VALUE) {
        std::string line;
        char buf[512];
        DWORD n = 0;
        bool running = true;
        while (running && ReadFile(in, buf, sizeof(buf), &n, nullptr) && n > 0) {
            for (DWORD i = 0; i < n && running; i++) {
                if (buf[i] != '\n') {
                    if (line.size() < kMaxLine) line.push_back(buf[i]);
                    continue;
                }
                running = self.Handle(line);
                line.clear();
            }
        }
    }
    self.stop.Set();
    // a thread principal pode estar presa no driver da placa, ou escrevendo para quem nao le mais: o programa acaba assim mesmo
    Sleep(kGraceMs);
    TerminateProcess(GetCurrentProcess(), 1);
    return 0;
}

bool Control::Handle(const std::string& line) {
    std::string cmd;
    unsigned long long n = 0;
    if (!JsonText(line, "cmd", cmd)) return true;
    if (cmd == "stop") return false;
    if (cmd == "keyframe") {
        keyframe = true;
        changed.Set();
    } else if (cmd == "bitrate" && JsonUInt(line, "kbps", n) && n >= 200 && n <= 100000) {
        kbps = static_cast<UINT>(n);
        changed.Set();
    }
    return true;
}
