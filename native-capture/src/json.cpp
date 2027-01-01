// SPDX-License-Identifier: GPL-3.0-or-later
#include "json.h"

#include <cstdio>
#include <cstring>

JsonLine::JsonLine(const char* ev) : text_("{\"ev\":\"") { text_.append(ev).push_back('"'); }

void JsonLine::Key(const char* key) { text_.append(",\"").append(key).append("\":"); }

JsonLine& JsonLine::Str(const char* key, const std::string& value) {
    Key(key);
    text_.push_back('"');
    for (const char c : value) {
        if (c == '"' || c == '\\') {
            text_.push_back('\\');
            text_.push_back(c);
        } else {
            text_.push_back(static_cast<unsigned char>(c) < 0x20 ? ' ' : c);
        }
    }
    text_.push_back('"');
    return *this;
}

JsonLine& JsonLine::Int(const char* key, long long value) {
    Key(key);
    text_.append(std::to_string(value));
    return *this;
}

JsonLine& JsonLine::Num(const char* key, double value, int decimals) {
    char buf[64];
    const int n = snprintf(buf, sizeof(buf), "%.*f", decimals, value);
    Key(key);
    text_.append(buf, n > 0 ? static_cast<size_t>(n) : 0);
    return *this;
}

bool JsonLine::Send() {
    text_.append("}\n");
    const HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!out || out == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    return WriteFile(out, text_.data(), static_cast<DWORD>(text_.size()), &written, nullptr) && written == text_.size();
}

std::string Utf8(const wchar_t* text) {
    if (!text || !*text) return std::string();
    const int n = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
    if (n <= 1) return std::string();
    std::string out(static_cast<size_t>(n - 1), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text, -1, out.data(), n, nullptr, nullptr);
    return out;
}

std::string HrText(HRESULT hr) {
    wchar_t* buf = nullptr;
    const DWORD n = FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        nullptr, static_cast<DWORD>(hr), 0, reinterpret_cast<wchar_t*>(&buf), 0, nullptr);
    std::string text = n ? Utf8(buf) : std::string();
    if (buf) LocalFree(buf);
    while (!text.empty() && (text.back() == ' ' || text.back() == '\r' || text.back() == '\n')) text.pop_back();
    return text.empty() ? std::string("(sem descricao)") : text;
}

bool SendError(const char* stage, HRESULT hr, const std::string& text) {
    char code[16];
    snprintf(code, sizeof(code), "0x%08lX", static_cast<unsigned long>(hr));
    return JsonLine("error").Str("stage", stage).Str("hr", code).Str("text", text).Send();
}

namespace {

/** Posicao do valor de `key` no primeiro nivel da linha, ou npos. O que esta dentro de texto, objeto ou lista nao conta. */
size_t ValueAt(const std::string& line, const char* key) {
    const std::string quoted = std::string("\"") + key + "\"";
    int depth = 0;
    for (size_t at = 0; at < line.size(); at++) {
        if (line[at] == '{' || line[at] == '[') depth++;
        if (line[at] == '}' || line[at] == ']') depth--;
        if (line[at] != '"') continue;
        const size_t start = at;
        for (at++; at < line.size() && line[at] != '"'; at++)
            if (line[at] == '\\') at++;
        const size_t colon = line.find_first_not_of(" \t", at + 1);
        if (depth == 1 && colon != std::string::npos && line[colon] == ':' && !line.compare(start, at + 1 - start, quoted))
            return line.find_first_not_of(" \t", colon + 1);
    }
    return std::string::npos;
}

}  // namespace

bool JsonText(const std::string& line, const char* key, std::string& out) {
    const size_t at = ValueAt(line, key);
    if (at == std::string::npos || line[at] != '"') return false;
    const size_t end = line.find('"', at + 1);
    if (end == std::string::npos) return false;
    out = line.substr(at + 1, end - at - 1);
    return true;
}

bool JsonUInt(const std::string& line, const char* key, unsigned long long& out) {
    size_t at = ValueAt(line, key);
    if (at == std::string::npos || line[at] < '0' || line[at] > '9') return false;
    out = 0;
    for (int digits = 0; at < line.size() && line[at] >= '0' && line[at] <= '9'; at++) {
        if (++digits > 12) return false;
        out = out * 10 + static_cast<unsigned>(line[at] - '0');
    }
    return at == line.size() || strchr(" \t\r,}", line[at]);   // 8000.5 e 8e3 nao sao 8000
}
