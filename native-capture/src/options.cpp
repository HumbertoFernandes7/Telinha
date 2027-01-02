// SPDX-License-Identifier: GPL-3.0-or-later
#include "options.h"

#include <algorithm>
#include <cwchar>
#include <vector>

#include "json.h"

namespace {

constexpr unsigned long long kMaxScreenIndex = 63;   // "screen:<n>": ate aqui e indice, acima disso e um HMONITOR

/** Decimal ou 0x..., entre min e max. */
bool Number(const wchar_t* text, unsigned long long min, unsigned long long max, unsigned long long& out) {
    if (!text || *text < L'0' || *text > L'9' || wcslen(text) > 20) return false;
    wchar_t* end = nullptr;
    out = wcstoull(text, &end, 0);
    return end && !*end && out >= min && out <= max;
}

/** Os monitores, o principal primeiro e o resto na ordem do Windows. */
std::vector<HMONITOR> Monitors() {
    std::vector<HMONITOR> list;
    EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR m, HDC, LPRECT, LPARAM arg) -> BOOL {
        reinterpret_cast<std::vector<HMONITOR>*>(arg)->push_back(m);
        return TRUE;
    }, reinterpret_cast<LPARAM>(&list));
    std::stable_partition(list.begin(), list.end(), [](HMONITOR m) {
        MONITORINFO info = { sizeof(info), {}, {}, 0 };
        return GetMonitorInfoW(m, &info) && (info.dwFlags & MONITORINFOF_PRIMARY);
    });
    return list;
}

/** Coordenada da tela, so em decimal (010 seria 8, e a live sairia de outra tela). A esquerda ou acima do principal e negativa. */
bool Coordinate(const std::wstring& text, LONG& out) {
    const bool negative = text.starts_with(L'-');
    const wchar_t* digits = text.c_str() + negative;
    unsigned long long n = 0;
    if ((digits[0] == L'0' && digits[1]) || !Number(digits, 0, LONG_MAX, n)) return false;
    out = negative ? -static_cast<LONG>(n) : static_cast<LONG>(n);
    return true;
}

bool ParseSource(const wchar_t* text, Options& o) {
    unsigned long long id = 0;
    if (!text) return false;
    if (!wcsncmp(text, L"screen@", 7)) {
        const std::wstring point = text + 7;
        const size_t comma = point.find(L',');
        POINT at = {};
        if (comma == std::wstring::npos || !Coordinate(point.substr(0, comma), at.x) || !Coordinate(point.substr(comma + 1), at.y)) return false;
        o.monitor = MonitorFromPoint(at, MONITOR_DEFAULTTONULL);
        return o.monitor != nullptr;
    }
    if (!wcsncmp(text, L"screen:", 7) && Number(text + 7, 0, UINTPTR_MAX, id)) {
        const auto monitors = Monitors();
        if (id <= kMaxScreenIndex) {
            o.monitor = id < monitors.size() ? monitors[static_cast<size_t>(id)] : nullptr;
        } else {
            const auto wanted = reinterpret_cast<HMONITOR>(static_cast<uintptr_t>(id));
            o.monitor = std::find(monitors.begin(), monitors.end(), wanted) != monitors.end() ? wanted : nullptr;
        }
        return o.monitor != nullptr;
    }
    if (!wcsncmp(text, L"window:", 7) && Number(text + 7, 1, UINTPTR_MAX, id)) {
        o.window = reinterpret_cast<HWND>(static_cast<uintptr_t>(id));
        return IsWindow(o.window) != FALSE;
    }
    return false;
}

/** "nome:porta" ou "ipv4:porta". */
bool ParseStun(const wchar_t* text, std::wstring& out) {
    const wchar_t* colon = text ? wcsrchr(text, L':') : nullptr;
    unsigned long long port = 0;
    if (!colon || colon == text || !Number(colon + 1, 1, 65535, port)) return false;
    out = text;
    return true;
}

}  // namespace

bool ParseOptions(int argc, wchar_t** argv, Options& o, std::string& why) {
    for (int i = 1; i < argc; i++) {
        const std::wstring name = argv[i];
        why = Utf8(name.c_str());
        if (name == L"--stats") {
            o.stats = true;
            continue;
        }
        if (name == L"--server") {
            o.server = true;
            continue;
        }
        const wchar_t* v = i + 1 < argc ? argv[++i] : nullptr;
        unsigned long long n = 0;
        if (name == L"--source" && ParseSource(v, o)) {
        } else if (name == L"--max-height" && Number(v, 720, 1440, n) && (n == 720 || n == 1080 || n == 1440)) {
            o.maxHeight = static_cast<UINT>(n);
        } else if (name == L"--fps" && Number(v, 5, 120, n)) {
            o.fps = static_cast<UINT>(n);
        } else if (name == L"--kbps" && Number(v, 200, 100000, n)) {
            o.kbps = static_cast<UINT>(n);
        } else if (name == L"--seconds" && Number(v, 1, 86400, n)) {
            o.seconds = static_cast<double>(n);
        } else if (name == L"--parent" && Number(v, 1, 0xFFFFFFFFull, n)) {
            o.parent = static_cast<DWORD>(n);
        } else if (name == L"--images" && Number(v, 1, 0xFFFFFFFFull, n)) {
            o.images = static_cast<DWORD>(n);
        } else if (name == L"--throttle" && Number(v, 0, 1, n)) {
            o.throttle = static_cast<UINT>(n);
        } else if (name == L"--speed" && Number(v, 0, 100, n)) {
            o.speed = static_cast<UINT>(n);
        } else if (name == L"--stun" && ParseStun(v, o.stun)) {
        } else if (name == L"--out" && v && *v) {
            o.out = v;
        } else {
            return false;
        }
    }
    why = "--source";
    return (o.monitor != nullptr) != (o.window != nullptr);
}
