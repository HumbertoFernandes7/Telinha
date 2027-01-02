/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// telinha-live.exe: captura uma tela ou janela e codifica UMA vez em H.265 na placa de video. Sem janela, sem icone, sem
// console. O video vai para o servidor (--server), para um arquivo (--out) ou e descartado. A mesma captura tambem pode ir, sem
// codificar, para outro processo (--images).
//
// Uso:
//     telinha-live.exe --source window:<HWND> | screen@<x>,<y> | screen:<indice ou HMONITOR>
//                      [--max-height 720|1080|1440] [--fps 60] [--kbps 12000] [--seconds <n>]
//                      [--out arquivo.h265] [--stats] [--parent <pid>] [--server [--stun <ipv4 ou nome>:<porta>]] [--speed 0..100]
//                      [--images <pid>]
//     telinha-live.exe --version
//
// screen@x,y e o monitor que tem esse ponto, em pixels reais (aceita negativo): e o unico jeito de dizer a tela certa, porque
// cada programa numera os monitores do seu jeito. screen:0, o monitor principal, fica para as medidas.
// --server abre uma porta UDP, diz as rotas deste PC e espera o comando connect. So codifica com o servidor respondendo: 3 s sem
// resposta, segura; 15 s, encerra. --stun soma as rotas o endereco publico dessa porta: o servidor da live precisa dele quando quem
// transmite esta em outra casa. Sem resposta em 1 s, vao so as locais.
// --images poe as imagens em texturas que o processo <pid> le direto da placa (images.h), quando o comando images mandar. Sem
// --server, e so isso que ele faz: nao abre o codificador, nem precisa de placa que tenha um, e o --out fica vazio.
// O quadro que sai tem um tamanho so, do comeco ao fim: 1280x720, 1920x1080 ou 2560x1440, pelo --max-height.
//
// Eventos no stdout e comandos no stdin, uma linha JSON cada (ver control.h):
//     {"ev":"ready",...}  {"ev":"stats",...}  {"ev":"size",...}  {"ev":"bitrate",...}
//     {"ev":"routes","list":"<ip>:<porta>,..."}  {"ev":"net","state":"connected|silent|back|lost|bye"}     so com --server
//     {"ev":"textures","set":1,"handles":"<n>,...","w":...,"h":...,"vendor":...,"device":...,"twins":0}     so com --images: o conjunto 1,
//                                                                   antes da primeira imagem dele. Os handles valem no <pid>
//                                                                   ate o conjunto seguinte ou o fim, e os numeros voltam:
//                                                                   "image" de outro conjunto e para ignorar. `twins`: quantas
//                                                                   outras placas do PC tem este mesmo codigo
//     {"ev":"image","set":1,"i":2,"n":...,"at":...}                 a placa terminou a textura 2: e de quem recebe, ate o "free". `at`:
//                                                                   hora da imagem, em us do QPC, sempre para a frente
//     {"ev":"end","reason":"seconds|stop|source-closed|parent-gone|stdout-closed|out-closed|server-gone|server-bye",...}
//     {"ev":"error","stage":"...","hr":"0x...","text":"..."}     e o programa acaba (codigo 1). Abrir de novo resolve quando a
//                                                                   etapa e gpu-lost (a placa reiniciou) ou encoder-stuck.
//                                                                   Com a etapa command, so a linha do stdin foi recusada: segue
//
// Encerra quando o stdin fecha, o processo --parent termina, a fonte fecha ou --seconds passa. O stdin fechado derruba o
// programa em ate 3 s mesmo com o driver da placa travado.
// Codigos de saida: 0 ok, 1 erro, 2 argumentos.

#include <mfapi.h>

#include "common.h"
#include "json.h"
#include "live.h"
#include "options.h"

namespace {

constexpr const char* kVersion = "telinha-live 1";

/** O Windows poupa energia de programa em segundo plano atrasando os temporizadores e baixando o processador: aqui nao. */
void KeepPace() {
    PROCESS_POWER_THROTTLING_STATE state = {};
    state.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
    state.ControlMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
    state.StateMask = 0;
    if (SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottling, &state, sizeof(state))) return;
    state.ControlMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED;   // Windows 10: so este existe
    SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottling, &state, sizeof(state));
}

int Run(const Options& options) {
    try {
        winrt::init_apartment(winrt::apartment_type::multi_threaded);
        Check(MFStartup(MF_VERSION, MFSTARTUP_LITE), "media-foundation");
        KeepPace();
        // nunca e destruido: num erro o driver pode travar ao fechar, e o aviso do erro tem de sair antes. O processo acaba logo
        // depois e o Windows solta tudo. No fim normal o Run ja fechou a captura e o codificador.
        (new Live(options))->Run();
        MFShutdown();
        return 0;
    } catch (const StageError& e) {
        SendError(e.stage, e.hr, HrText(e.hr));
    } catch (const winrt::hresult_error& e) {
        SendError("windows", e.code(), HrText(e.code()));
    } catch (const std::exception&) {
        SendError("memory", E_OUTOFMEMORY, HrText(E_OUTOFMEMORY));
    }
    return 1;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (argc == 2 && !wcscmp(argv[1], L"--version")) {
        JsonLine("version").Str("version", kVersion).Send();
        return 0;
    }
    Options options;
    std::string why;
    if (!ParseOptions(argc, argv, options, why)) {
        SendError("usage", E_INVALIDARG, "argumento invalido: " + why);
        return 2;
    }
    const int code = Run(options);
    // as threads do Windows (captura, Media Foundation) e a leitura do stdin ainda podem estar vivas: sai sem esperar por elas
    TerminateProcess(GetCurrentProcess(), static_cast<UINT>(code));
    return code;
}
