// SPDX-License-Identifier: GPL-3.0-or-later
// Conversa com quem abriu o programa: uma linha JSON por mensagem. Eventos saem no stdout; comandos entram no stdin.
#pragma once

#include <string>

#include "common.h"

/** Monta e manda uma linha: JsonLine("ready").Int("w", 1920).Send(). */
class JsonLine {
public:
    explicit JsonLine(const char* ev);
    JsonLine& Str(const char* key, const std::string& value);
    JsonLine& Int(const char* key, long long value);
    JsonLine& Num(const char* key, double value, int decimals = 2);
    JsonLine& Bool(const char* key, bool value);
    /** false = ninguem mais le o stdout. */
    bool Send();

private:
    void Key(const char* key);
    std::string text_;
};

std::string Utf8(const wchar_t* text);
/** Texto do Windows para o codigo, em uma linha so. */
std::string HrText(HRESULT hr);
bool SendError(const char* stage, HRESULT hr);

/** Le um campo de uma linha JSON simples (um nivel so). false = nao tem. */
bool JsonText(const std::string& line, const char* key, std::string& out);
bool JsonUInt(const std::string& line, const char* key, unsigned long long& out);
