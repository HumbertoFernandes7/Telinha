// SPDX-License-Identifier: GPL-3.0-or-later
// Linha de comando do telinha-live.exe.
#pragma once

#include <string>

#include "common.h"

struct Options {
    HMONITOR monitor = nullptr;   // um dos dois
    HWND window = nullptr;
    UINT maxHeight = 1080;
    UINT fps = 60;
    UINT kbps = 12000;
    double seconds = 0;           // 0 = ate mandarem parar
    std::wstring out;             // vazio = descarta o video
    bool stats = false;
    DWORD parent = 0;
    bool server = false;          // o video vai para o servidor que o "connect" disser (control.h)
    DWORD images = 0;             // processo que recebe as imagens em texturas da placa (images.h); 0 = ninguem
    std::wstring stun;            // "nome:porta" de um servidor STUN, para o --server dizer tambem o endereco publico; vazio = so os locais
    UINT throttle = 1;            // diagnostico: 0 = recebe todo quadro que o Windows montar
    UINT speed = 0;               // AVEncCommonQualityVsSpeed do codificador: 0 = mais leve, 100 = melhor imagem
};

/** false = argumento errado (`why` diz qual). */
bool ParseOptions(int argc, wchar_t** argv, Options& o, std::string& why);
