// SPDX-License-Identifier: GPL-3.0-or-later
#include "control.h"

#include <ws2tcpip.h>

#include <algorithm>
#include <utility>

#include "json.h"

namespace {
constexpr size_t kMaxLine = 64 * 1024;   // linha maior que isso e lixo: joga fora inteira
constexpr size_t kMaxRefused = 16;       // quem manda lixo sem parar nao enche a memoria
constexpr size_t kMaxFreed = 1024;       // idem: os de verdade nunca passam do numero de texturas
constexpr DWORD kGraceMs = 3000;         // o fim normal leva menos de 1 s
constexpr size_t kMaxRoutes = 6;

template <size_t N>
bool ReadHex(const std::string& line, const char* key, std::array<BYTE, N>& out) {
    std::string text;
    if (!JsonText(line, key, text) || text.size() != 2 * N) return false;
    for (size_t i = 0; i < text.size(); i++) {
        const char c = text[i];
        const int digit = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
        if (digit < 0) return false;
        out[i / 2] = static_cast<BYTE>(out[i / 2] << 4 | digit);
    }
    return true;
}

/** "192.168.0.50:8788,...", de 1 a 6. */
bool ReadRoutes(const std::string& line, std::vector<sockaddr_in>& out) {
    std::string text;
    if (!JsonText(line, "routes", text)) return false;
    for (size_t at = 0; at <= text.size();) {
        const size_t comma = std::min(text.find(',', at), text.size());
        const size_t colon = text.find(':', at);
        if (colon >= comma || comma - colon > 6 || out.size() == kMaxRoutes) return false;
        sockaddr_in route = {};
        route.sin_family = AF_INET;
        if (inet_pton(AF_INET, text.substr(at, colon - at).c_str(), &route.sin_addr) != 1) return false;
        UINT port = 0;
        for (size_t i = colon + 1; i < comma; i++) {
            if (text[i] < '0' || text[i] > '9') return false;
            port = port * 10 + (text[i] - '0');
        }
        if (!port || port > 65535) return false;
        route.sin_port = htons(static_cast<u_short>(port));
        out.push_back(route);
        at = comma + 1;
    }
    return true;
}

/** nullptr = certo. Senao diz qual campo esta errado, nunca o que veio nele: pode ser chave ou endereco. */
const char* ReadSession(const std::string& line, Session& session) {
    unsigned long long id = 0;
    if (!JsonUInt(line, "sid", id) || id > 0xFFFFFF) return "connect invalido: sid";
    session.id = static_cast<UINT32>(id);
    if (!ReadHex(line, "up", session.upKey)) return "connect invalido: up";
    if (!ReadHex(line, "down", session.downKey)) return "connect invalido: down";
    if (!ReadHex(line, "upsalt", session.upSalt)) return "connect invalido: upsalt";
    if (!ReadHex(line, "downsalt", session.downSalt)) return "connect invalido: downsalt";
    if (!ReadRoutes(line, session.routes)) return "connect invalido: routes";
    return nullptr;
}

}  // namespace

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
        bool running = true, tooLong = false;
        while (running && ReadFile(in, buf, sizeof(buf), &n, nullptr) && n > 0) {
            for (DWORD i = 0; i < n && running; i++) {
                if (buf[i] == '\n') {
                    running = tooLong || self.Handle(line);
                    tooLong = false;
                    line.clear();
                } else if (line.size() < kMaxLine) {
                    line.push_back(buf[i]);
                } else if (!tooLong) {
                    tooLong = true;
                    self.Refuse("linha maior que 64 KB");
                }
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
    if (line.find_first_not_of(" \t\r") == std::string::npos) return true;
    std::string cmd;
    unsigned long long n = 0;
    if (JsonText(line, "cmd", cmd) && cmd == "stop") return false;
    if (cmd == "keyframe") {
        keyframe = true;
        changed.Set();
    } else if (cmd == "free") {
        Freed freed;
        if (!JsonUInt(line, "set", freed.set) || !JsonUInt(line, "i", freed.i)) freed = {};
        const std::lock_guard lock(mutex_);
        if (freed_.size() < kMaxFreed) freed_.push_back(freed);
        changed.Set();
    } else if (cmd == "connect") {
        Session session;
        const char* why = connected_ ? "connect repetido: um por programa" : ReadSession(line, session);
        if (why) {
            Refuse(why);
            return true;
        }
        connected_ = true;
        const std::lock_guard lock(mutex_);
        session_ = std::move(session);
        changed.Set();
    } else if (cmd == "images") {
        if (!JsonUInt(line, "on", n) || n > 1) {
            Refuse("images invalido: on 0 ou 1");
            return true;
        }
        images = static_cast<int>(n);
        changed.Set();
    } else if (cmd != "bitrate") {
        Refuse("comando desconhecido");
    } else if (!JsonUInt(line, "kbps", n) || n < 200 || n > 100000) {
        Refuse("kbps invalido: de 200 a 100000");
    } else {
        kbps = static_cast<UINT>(n);
        changed.Set();
    }
    return true;
}

void Control::Refuse(const char* why) {
    {
        const std::lock_guard lock(mutex_);
        if (refused_.size() < kMaxRefused) refused_.push_back(why);
    }
    changed.Set();
}

std::optional<Session> Control::TakeConnect() {
    const std::lock_guard lock(mutex_);
    return std::exchange(session_, std::nullopt);
}

std::vector<Freed> Control::TakeFreed() {
    const std::lock_guard lock(mutex_);
    return std::exchange(freed_, {});
}

std::vector<const char*> Control::TakeRefused() {
    const std::lock_guard lock(mutex_);
    return std::exchange(refused_, {});
}
