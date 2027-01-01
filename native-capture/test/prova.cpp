// SPDX-License-Identifier: GPL-3.0-or-later
// O telinha-live --server sem captura e sem placa: le um .h265 ja pronto e o manda pelo mesmo transporte, em volta, com os mesmos
// comandos no stdin e os mesmos avisos no stdout. Serve aos testes do servidor (servidor/interop_test.go) e a prova do caminho.
//
//     prova.exe <video.h265> [--fps 60] [--kbps 12000] [--busy <ms>]
//
// --busy: a thread principal trava tantos ms depois de cada imagem, como um codificador que nao da conta.
// Alem dos avisos do telinha-live: {"ev":"awake","on":0|1}, quando muda se o PC esta proibido de suspender.

#include <cstdio>
#include <cstdlib>
#include <string>
#include <utility>
#include <vector>

#include "control.h"
#include "hevc.h"
#include "json.h"
#include "link.h"
#include "stats.h"

namespace {

struct Image {
    size_t from, size;
    bool key;
};

std::vector<BYTE> Load(const wchar_t* path) {
    std::vector<BYTE> data;
    FILE* file = nullptr;
    if (_wfopen_s(&file, path, L"rb") || !file) return data;
    fseek(file, 0, SEEK_END);
    data.resize(static_cast<size_t>(ftell(file)));
    fseek(file, 0, SEEK_SET);
    data.resize(fread(data.data(), 1, data.size(), file));
    fclose(file);
    return data;
}

/** Cada VPS, SPS, PPS, aviso de imagem ou primeiro pedaco depois de um pedaco de imagem comeca outra. */
std::vector<Image> Images(const std::vector<BYTE>& data) {
    std::vector<Image> images;
    size_t from = 0;
    bool picture = false, key = false;
    const auto close = [&](size_t to) {
        if (picture) images.push_back({ from, to - from, key });
        from = to;
        picture = key = false;
    };
    for (size_t at = NextStart(data.data(), data.size(), 0); at + 5 < data.size(); at = NextStart(data.data(), data.size(), at + 3)) {
        const int type = data[at + 3] >> 1 & 0x3F;
        const bool first = type < 32 ? (data[at + 5] & 0x80) != 0 : type <= 35;
        if (first && picture) close(at);
        if (type < 32) {
            picture = true;
            key |= type >= 16 && type <= 23;
        }
    }
    close(data.size());
    return images;
}

int Run(const wchar_t* path, UINT fps, UINT kbps, UINT busyMs) {
    const std::vector<BYTE> video = Load(path);
    const std::vector<Image> images = Images(video);
    if (images.empty() || !images.front().key) throw StageError{ "video", E_INVALIDARG };

    Control control;
    Event network;
    WaitTimer pace, tick;
    Link link(network.get(), kbps);
    ParameterSets parameters;
    Stats stats;
    control.Start();
    JsonLine("ready").Int("images", static_cast<long long>(images.size())).Int("fps", fps).Int("kbps", kbps).Send();
    link.Open({});
    tick.Every(1000);

    const Hns step = kHnsPerSecond / fps;
    Hns next = 0;
    size_t at = 0;
    const Image* encoding = nullptr;   // como na placa, cada imagem sai uma vez depois de entrar: a que ficou la no silencio sai na volta
    bool key = true, awake = false;
    const char* reason = nullptr;
    const HANDLE waits[] = { control.stop.get(), control.changed.get(), network.get(), tick.get(), pace.get() };
    while (!reason) {
        switch (WaitForMultipleObjects(ARRAYSIZE(waits), waits, FALSE, INFINITE) - WAIT_OBJECT_0) {
        case 0: reason = "stop"; break;
        case 1:
            for (const char* why : control.TakeRefused()) SendError("command", E_INVALIDARG, why);
            if (control.keyframe.exchange(false)) key = true;
            if (const UINT wanted = control.kbps.exchange(0)) JsonLine("bitrate").Int("kbps", link.Want(wanted)).Send();
            if (const auto session = control.TakeConnect()) link.Connect(*session);
            break;
        case 2: {
            const Link::News news = link.Update();
            if (news.key) key = true;
            if (news.started) next = Now();
            if (news.kbps) JsonLine("bitrate").Int("kbps", news.kbps).Send();
            reason = news.end;
            const EXECUTION_STATE state = SetThreadExecutionState(ES_CONTINUOUS);
            SetThreadExecutionState(state);
            const bool on = (state & ES_SYSTEM_REQUIRED) && (state & ES_DISPLAY_REQUIRED);
            if (on != awake) JsonLine("awake").Int("on", on).Send();
            awake = on;
            break;
        }
        case 3: {
            const NetStats net = link.TakeStats();
            if (!stats.SendSecond({}, "", &net)) reason = "stdout-closed";
            break;
        }
        }
        if (reason || !link.Sending()) continue;
        if (const Hns now = Now(); now >= next) {
            if (key) at = 0;
            key = false;
            if (const Image* image = std::exchange(encoding, &images[at++ % images.size()])) {
                const BYTE* data = video.data() + image->from;
                bool isKey = false;
                const auto& prefix = parameters.Inspect(data, image->size, isKey);
                link.Send(prefix, { data, image->size }, now, isKey);
                stats.Captured(1);
                stats.Encoded(now, now, now, Now(), image->size + prefix.size(), isKey, false);
            }
            next = std::max(next + step, now);
            if (busyMs) Sleep(busyMs);
        }
        pace.In(next - Now());
    }
    link.Close();
    stats.SendTotal(reason);
    return 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    UINT fps = 60, kbps = 12000, busyMs = 0;
    for (int i = 2; i + 1 < argc; i += 2) {
        const std::wstring name = argv[i];
        const auto value = static_cast<UINT>(_wtoi(argv[i + 1]));
        (name == L"--fps" ? fps : name == L"--kbps" ? kbps : busyMs) = value;
    }
    int code = 1;
    try {
        code = argc > 1 && fps ? Run(argv[1], fps, kbps, busyMs) : 2;
    } catch (const StageError& e) {
        SendError(e.stage, e.hr, HrText(e.hr));
    }
    TerminateProcess(GetCurrentProcess(), static_cast<UINT>(code));
    return code;
}
